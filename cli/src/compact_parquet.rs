use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use bytes::Bytes;
use parquet::basic::{Compression, Encoding, LogicalType, Repetition, TimeUnit, Type as Physical, ZstdLevel};
use parquet::data_type::{BoolType, ByteArray, ByteArrayType, DoubleType, FloatType, Int32Type, Int64Type};
use parquet::file::properties::{WriterProperties, WriterVersion};
use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::file::writer::SerializedFileWriter;
use parquet::record::Field;
use parquet::schema::types::{ColumnPath, Type};

use crate::error::{CliError, Result};

const ROW_GROUP_ROWS: usize = 150_000;

#[derive(Debug, Clone)]
pub struct MergedParquet {
    pub bytes: Vec<u8>,
    pub rows: usize,
    pub min_ts_ms: i64,
    pub max_ts_ms: i64,
}

#[derive(Debug, Clone)]
struct ColSpec {
    name: String,
    physical: Physical,
    logical: Option<LogicalType>,
}

#[derive(Debug, Clone)]
enum Cell {
    Null,
    Bool(bool),
    I32(i32),
    I64(i64),
    F32(f32),
    F64(f64),
    Str(String),
}

fn field_to_ms(f: &Field, logical: Option<&LogicalType>) -> Option<i64> {
    match f {
        Field::TimestampMillis(v) => Some(*v),
        Field::TimestampMicros(v) => Some(v.div_euclid(1_000)),
        Field::Long(v) => match logical {
            Some(LogicalType::Timestamp { unit: TimeUnit::MILLIS, .. }) => Some(*v),
            Some(LogicalType::Timestamp { unit: TimeUnit::MICROS, .. }) => Some(v.div_euclid(1_000)),
            Some(LogicalType::Timestamp { unit: TimeUnit::NANOS, .. }) => Some(v.div_euclid(1_000_000)),
            _ => {
                let a = v.abs();
                if a > 10_000_000_000_000_000 {
                    Some(v.div_euclid(1_000_000))
                } else if a > 10_000_000_000_000 {
                    Some(v.div_euclid(1_000))
                } else {
                    Some(*v)
                }
            }
        },
        _ => None,
    }
}

fn raw_ts_units_from_field(f: &Field, target: Option<&LogicalType>) -> Option<i64> {
    let ms_unit = match target {
        Some(LogicalType::Timestamp { unit: TimeUnit::MILLIS, .. }) => 1i64,
        Some(LogicalType::Timestamp { unit: TimeUnit::MICROS, .. }) => 1_000i64,
        Some(LogicalType::Timestamp { unit: TimeUnit::NANOS, .. }) => 1_000_000i64,
        _ => return match f {
            Field::Long(v) => Some(*v),
            Field::Int(v) => Some(*v as i64),
            Field::TimestampMillis(v) => Some(*v),
            Field::TimestampMicros(v) => Some(*v),
            _ => None,
        },
    };
    match f {
        Field::TimestampMillis(v) => Some(v.saturating_mul(ms_unit)),
        Field::TimestampMicros(v) => {
            if ms_unit == 1_000 {
                Some(*v)
            } else if ms_unit == 1_000_000 {
                Some(v.saturating_mul(1_000))
            } else {
                Some(v.div_euclid(1_000))
            }
        }
        Field::Long(v) => Some(*v),
        _ => None,
    }
}

fn convert_field(f: &Field, spec: &ColSpec) -> Cell {
    if matches!(f, Field::Null) {
        return Cell::Null;
    }
    match spec.physical {
        Physical::BOOLEAN => match f {
            Field::Bool(b) => Cell::Bool(*b),
            _ => Cell::Null,
        },
        Physical::INT32 => match f {
            Field::Int(v) => Cell::I32(*v),
            Field::Short(v) => Cell::I32(*v as i32),
            Field::Byte(v) => Cell::I32(*v as i32),
            Field::UInt(v) => Cell::I32(*v as i32),
            Field::Long(v) => Cell::I32(*v as i32),
            _ => Cell::Null,
        },
        Physical::INT64 => {
            if let Some(v) = raw_ts_units_from_field(f, spec.logical.as_ref()) {
                Cell::I64(v)
            } else {
                match f {
                    Field::Long(v) => Cell::I64(*v),
                    Field::Int(v) => Cell::I64(*v as i64),
                    Field::ULong(v) => Cell::I64(*v as i64),
                    _ => Cell::Null,
                }
            }
        }
        Physical::FLOAT => match f {
            Field::Float(v) => Cell::F32(*v),
            Field::Double(v) => Cell::F32(*v as f32),
            _ => Cell::Null,
        },
        Physical::DOUBLE => match f {
            Field::Double(v) => Cell::F64(*v),
            Field::Float(v) => Cell::F64(*v as f64),
            Field::Long(v) => Cell::F64(*v as f64),
            Field::Int(v) => Cell::F64(*v as f64),
            _ => Cell::Null,
        },
        Physical::BYTE_ARRAY => match f {
            Field::Str(s) => Cell::Str(s.clone()),
            Field::Bytes(b) => Cell::Str(String::from_utf8_lossy(b.data()).into_owned()),
            _ => Cell::Null,
        },
        _ => Cell::Null,
    }
}

/// Merge multiple Parquet files for a single partition `[start_ms, end_ms)`:
/// - Unions column schemas across inputs (handles schema evolution cleanly)
/// - Ensures an explicit `record_id` UTF-8 column is present (from column or fallback R2 rid)
/// - Filters rows to `start_ms <= ts_ms < end_ms`
/// - Deduplicates by `(record_id, ts_ms)` keeping the highest `computed_at` (or later input)
/// - Sorts ascending by `(ts_ms, record_id)`
/// - Writes ZSTD level 3 Parquet preserving exact physical/logical types and DELTA_BINARY_PACKED on ints
pub fn merge_parquet_partition(
    inputs: &[(Option<String>, Vec<u8>)],
    ts_col: &str,
    start_ms: i64,
    end_ms: i64,
) -> Result<Option<MergedParquet>> {
    // 1. Collect union schema in stable order (skipping virtual hive day/month if ever present)
    let mut cols: Vec<ColSpec> = Vec::new();
    let mut col_idx: HashMap<String, usize> = HashMap::new();

    for (_, bytes) in inputs {
        let reader = SerializedFileReader::new(Bytes::from(bytes.clone()))
            .map_err(|e| CliError::Message(format!("Failed to open input parquet: {e}")))?;
        let schema = reader.metadata().file_metadata().schema();
        for field in schema.get_fields() {
            let name = field.name().to_string();
            if name == "day" || name == "month" {
                continue;
            }
            if !field.is_primitive() {
                continue;
            }
            if !col_idx.contains_key(&name) {
                let idx = cols.len();
                col_idx.insert(name.clone(), idx);
                cols.push(ColSpec {
                    name,
                    physical: field.get_physical_type(),
                    logical: field.get_basic_info().logical_type_ref().cloned(),
                });
            }
        }
    }

    if !col_idx.contains_key("record_id") {
        let idx = cols.len();
        col_idx.insert("record_id".to_string(), idx);
        cols.push(ColSpec {
            name: "record_id".to_string(),
            physical: Physical::BYTE_ARRAY,
            logical: Some(LogicalType::String),
        });
    }

    let ts_idx = *col_idx
        .get(ts_col)
        .ok_or_else(|| CliError::Message(format!("Timestamp column `{ts_col}` not found in input parquets")))?;
    let rid_idx = col_idx["record_id"];
    let computed_at_idx = col_idx.get("computed_at").copied();

    // 2. Read rows, filter to [start_ms, end_ms), deduplicate by (ts_ms, record_id)
    // Key is (ts_ms, record_id) in BTreeMap so iteration is automatically sorted ascending!
    let mut dedup: BTreeMap<(i64, String), (i64, usize, Vec<Cell>)> = BTreeMap::new();

    for (input_ord, (fallback_rid, bytes)) in inputs.iter().enumerate() {
        let reader = SerializedFileReader::new(Bytes::from(bytes.clone()))
            .map_err(|e| CliError::Message(format!("Failed to read input parquet: {e}")))?;
        let file_schema = reader.metadata().file_metadata().schema();
        let mut src_logical: HashMap<String, Option<LogicalType>> = HashMap::new();
        for f in file_schema.get_fields() {
            src_logical.insert(
                f.name().to_string(),
                f.get_basic_info().logical_type_ref().cloned(),
            );
        }

        let iter = reader
            .get_row_iter(None)
            .map_err(|e| CliError::Message(format!("Failed to iterate parquet rows: {e}")))?;
        for row_res in iter {
            let row = row_res.map_err(|e| CliError::Message(format!("Parquet row error: {e}")))?;
            let mut cells = vec![Cell::Null; cols.len()];
            let mut ts_ms: Option<i64> = None;
            let mut row_rid: Option<String> = None;
            let mut computed_ms: i64 = i64::MIN;

            for (name, field) in row.get_column_iter() {
                let Some(&ci) = col_idx.get(name.as_str()) else {
                    continue;
                };
                if ci == ts_idx {
                    let src_lt = src_logical.get(name.as_str()).and_then(|x| x.as_ref());
                    ts_ms = field_to_ms(field, src_lt.or(cols[ci].logical.as_ref()));
                }
                if ci == rid_idx {
                    if let Field::Str(s) = field {
                        if !s.is_empty() {
                            row_rid = Some(s.clone());
                        }
                    }
                }
                if Some(ci) == computed_at_idx {
                    let src_lt = src_logical.get(name.as_str()).and_then(|x| x.as_ref());
                    if let Some(cm) = field_to_ms(field, src_lt.or(cols[ci].logical.as_ref())) {
                        computed_ms = cm;
                    }
                }
                cells[ci] = convert_field(field, &cols[ci]);
            }

            let Some(t_ms) = ts_ms else {
                continue;
            };
            if t_ms < start_ms || t_ms >= end_ms {
                continue;
            }
            let rid = row_rid
                .or_else(|| fallback_rid.clone())
                .unwrap_or_default();
            cells[rid_idx] = Cell::Str(rid.clone());

            let key = (t_ms, rid);
            match dedup.get(&key) {
                Some((prev_comp, prev_ord, _))
                    if *prev_comp > computed_ms || (*prev_comp == computed_ms && *prev_ord > input_ord) => {}
                _ => {
                    dedup.insert(key, (computed_ms, input_ord, cells));
                }
            }
        }
    }

    if dedup.is_empty() {
        return Ok(None);
    }

    let min_ts_ms = dedup.keys().next().map(|(t, _)| *t).unwrap();
    let max_ts_ms = dedup.keys().next_back().map(|(t, _)| *t).unwrap();
    let rows: Vec<Vec<Cell>> = dedup.into_values().map(|(_, _, c)| c).collect();
    let n_rows = rows.len();

    // 3. Build output Parquet schema & properties
    let mut fields = Vec::with_capacity(cols.len());
    for c in &cols {
        let mut b = Type::primitive_type_builder(&c.name, c.physical)
            .with_repetition(Repetition::OPTIONAL);
        if let Some(lt) = &c.logical {
            b = b.with_logical_type(Some(lt.clone()));
        }
        fields.push(Arc::new(
            b.build()
                .map_err(|e| CliError::Message(format!("Parquet schema field error: {e}")))?,
        ));
    }
    let schema = Arc::new(
        Type::group_type_builder("schema")
            .with_fields(fields)
            .build()
            .map_err(|e| CliError::Message(format!("Parquet schema error: {e}")))?,
    );

    let level = ZstdLevel::try_new(3)
        .map_err(|e| CliError::Message(format!("Zstd level error: {e}")))?;
    let mut props_builder = WriterProperties::builder()
        .set_compression(Compression::ZSTD(level))
        .set_dictionary_enabled(false)
        .set_writer_version(WriterVersion::PARQUET_2_0)
        .set_max_row_group_size(ROW_GROUP_ROWS)
        .set_created_by("er1-cli compact".to_string());
    for c in &cols {
        if matches!(c.physical, Physical::INT32 | Physical::INT64) {
            props_builder = props_builder
                .set_column_encoding(ColumnPath::from(c.name.as_str()), Encoding::DELTA_BINARY_PACKED);
        }
    }
    let props = Arc::new(props_builder.build());

    let mut buf = Vec::new();
    {
        let mut writer = SerializedFileWriter::new(&mut buf, schema, props)
            .map_err(|e| CliError::Message(format!("Parquet writer init error: {e}")))?;
        let mut start = 0usize;
        while start < n_rows {
            let end = (start + ROW_GROUP_ROWS).min(n_rows);
            let mut rg = writer
                .next_row_group()
                .map_err(|e| CliError::Message(format!("Parquet row group error: {e}")))?;
            for (ci, c) in cols.iter().enumerate() {
                let mut cw = rg
                    .next_column()
                    .map_err(|e| CliError::Message(format!("Parquet column error: {e}")))?
                    .ok_or_else(|| CliError::Message("Missing parquet column writer".to_string()))?;
                let slice = &rows[start..end];
                let defs: Vec<i16> = slice
                    .iter()
                    .map(|r| if matches!(r[ci], Cell::Null) { 0 } else { 1 })
                    .collect();
                match c.physical {
                    Physical::BOOLEAN => {
                        let vals: Vec<bool> = slice
                            .iter()
                            .filter_map(|r| match r[ci] {
                                Cell::Bool(v) => Some(v),
                                _ => None,
                            })
                            .collect();
                        cw.typed::<BoolType>()
                            .write_batch(&vals, Some(&defs), None)
                            .map_err(|e| CliError::Message(format!("Write bool col {}: {e}", c.name)))?;
                    }
                    Physical::INT32 => {
                        let vals: Vec<i32> = slice
                            .iter()
                            .filter_map(|r| match r[ci] {
                                Cell::I32(v) => Some(v),
                                _ => None,
                            })
                            .collect();
                        cw.typed::<Int32Type>()
                            .write_batch(&vals, Some(&defs), None)
                            .map_err(|e| CliError::Message(format!("Write i32 col {}: {e}", c.name)))?;
                    }
                    Physical::INT64 => {
                        let vals: Vec<i64> = slice
                            .iter()
                            .filter_map(|r| match r[ci] {
                                Cell::I64(v) => Some(v),
                                _ => None,
                            })
                            .collect();
                        cw.typed::<Int64Type>()
                            .write_batch(&vals, Some(&defs), None)
                            .map_err(|e| CliError::Message(format!("Write i64 col {}: {e}", c.name)))?;
                    }
                    Physical::FLOAT => {
                        let vals: Vec<f32> = slice
                            .iter()
                            .filter_map(|r| match r[ci] {
                                Cell::F32(v) => Some(v),
                                _ => None,
                            })
                            .collect();
                        cw.typed::<FloatType>()
                            .write_batch(&vals, Some(&defs), None)
                            .map_err(|e| CliError::Message(format!("Write f32 col {}: {e}", c.name)))?;
                    }
                    Physical::DOUBLE => {
                        let vals: Vec<f64> = slice
                            .iter()
                            .filter_map(|r| match r[ci] {
                                Cell::F64(v) => Some(v),
                                _ => None,
                            })
                            .collect();
                        cw.typed::<DoubleType>()
                            .write_batch(&vals, Some(&defs), None)
                            .map_err(|e| CliError::Message(format!("Write f64 col {}: {e}", c.name)))?;
                    }
                    Physical::BYTE_ARRAY => {
                        let vals: Vec<ByteArray> = slice
                            .iter()
                            .filter_map(|r| match &r[ci] {
                                Cell::Str(s) => Some(ByteArray::from(s.as_str())),
                                _ => None,
                            })
                            .collect();
                        cw.typed::<ByteArrayType>()
                            .write_batch(&vals, Some(&defs), None)
                            .map_err(|e| CliError::Message(format!("Write str col {}: {e}", c.name)))?;
                    }
                    _ => {}
                }
                cw.close()
                    .map_err(|e| CliError::Message(format!("Close col {}: {e}", c.name)))?;
            }
            rg.close()
                .map_err(|e| CliError::Message(format!("Close row group: {e}")))?;
            start = end;
        }
        writer
            .close()
            .map_err(|e| CliError::Message(format!("Close parquet writer: {e}")))?;
    }

    Ok(Some(MergedParquet {
        bytes: buf,
        rows: n_rows,
        min_ts_ms,
        max_ts_ms,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parquet_read::read_hr_1min;
    use ecg_core::metrics::Hr1MinRow;

    fn sample_hr_row(ts_ms: i64, mean_hr: f32) -> Hr1MinRow {
        Hr1MinRow {
            ts_ms,
            n_beats: 65,
            mean_hr,
            min_hr: mean_hr - 3.0,
            max_hr: mean_hr + 4.0,
            mean_rr_ms: 60000.0 / mean_hr,
            artifact_frac: 0.0,
            mean_sqi: 0.95,
            hours_since_start: 0.1,
            hr_p05: mean_hr - 2.0,
            hr_p95: mean_hr + 2.0,
        }
    }

    #[test]
    fn merges_dedupes_filters_and_preserves_record_id() {
        let base_ms = 1_766_764_800_000i64; // 2025-12-27T00:00:00+08:00
        let r1 = sample_hr_row(base_ms + 60_000, 62.0);
        let r2_old = sample_hr_row(base_ms + 120_000, 64.0);
        let r2_new = sample_hr_row(base_ms + 120_000, 66.0);
        let r3 = sample_hr_row(base_ms + 180_000, 70.0);

        let p1 = ecg_core::parquet_out::write_hr_1min_with_rid(
            &[("R20251227000000", &r1), ("R20251227000000", &r2_old)],
            1000,
        )
        .unwrap();
        let p2 = ecg_core::parquet_out::write_hr_1min_with_rid(
            &[("R20251227000000", &r2_new), ("R20251227000200", &r3)],
            2000,
        )
        .unwrap();

        let merged = merge_parquet_partition(
            &[(None, p1), (None, p2)],
            "ts",
            base_ms,
            base_ms + 86_400_000,
        )
        .unwrap()
        .expect("merged parquet");

        assert_eq!(merged.rows, 3);
        assert_eq!(merged.min_ts_ms, base_ms + 60_000);
        assert_eq!(merged.max_ts_ms, base_ms + 180_000);

        let decoded = read_hr_1min(merged.bytes).unwrap();
        assert_eq!(decoded.len(), 3);
        assert!((decoded[0].mean_hr.unwrap() - 62.0).abs() < 1e-4);
        // Newer computed_at (2000 > 1000) won for duplicate (R20251227000000, base+120s)
        assert!((decoded[1].mean_hr.unwrap() - 66.0).abs() < 1e-4);
        assert!((decoded[2].mean_hr.unwrap() - 70.0).abs() < 1e-4);
    }
}
