/** Workout labels only. All clipping/layout functions tolerate absent or corrupt sidecar data. */
import { isWorkout } from '../workouts';
import type { Workout } from '../workouts';

// HKWorkoutActivityType raw values; 81 is not defined in the SDK.
const TYPES: Record<number, [string, string]> = {
  1: ['美式橄榄球', '#7E8EAD'],
  2: ['射箭', '#A08065'],
  3: ['澳式橄榄球', '#7E8EAD'],
  4: ['羽毛球', '#7E8EAD'],
  5: ['棒球', '#7E8EAD'],
  6: ['篮球', '#7E8EAD'],
  7: ['保龄球', '#7E8EAD'],
  8: ['拳击', '#9381A6'],
  9: ['攀岩', '#A08065'],
  10: ['板球', '#7E8EAD'],
  11: ['交叉训练', '#9381A6'],
  12: ['冰壶', '#7E8EAD'],
  13: ['骑行', '#5A8E9A'],
  14: ['舞蹈', '#9B8B9E'],
  15: ['舞蹈健身', '#9B8B9E'],
  16: ['椭圆机', '#7E8EAD'],
  17: ['马术', '#A08065'],
  18: ['击剑', '#7E8EAD'],
  19: ['钓鱼', '#5A8E9A'],
  20: ['功能性力量训练', '#9381A6'],
  21: ['高尔夫', '#6A937A'],
  22: ['体操', '#9381A6'],
  23: ['手球', '#7E8EAD'],
  24: ['徒步', '#6A937A'],
  25: ['曲棍球', '#7E8EAD'],
  26: ['狩猎', '#6A937A'],
  27: ['长曲棍球', '#7E8EAD'],
  28: ['武术', '#9381A6'],
  29: ['身心训练', '#9B8B9E'],
  30: ['混合代谢有氧训练', '#7E8EAD'],
  31: ['桨类运动', '#5A8E9A'],
  32: ['体能游戏', '#7D9B75'],
  33: ['准备与恢复', '#9B8B9E'],
  34: ['美式壁球', '#7E8EAD'],
  35: ['划船', '#5A8E9A'],
  36: ['英式橄榄球', '#7E8EAD'],
  37: ['跑步', '#748BA6'],
  38: ['帆船', '#5A8E9A'],
  39: ['滑冰与滑轮运动', '#7E8EAD'],
  40: ['雪上运动', '#7E8EAD'],
  41: ['足球', '#7E8EAD'],
  42: ['垒球', '#7E8EAD'],
  43: ['壁球', '#7E8EAD'],
  44: ['爬楼机', '#9381A6'],
  45: ['冲浪', '#599FA7'],
  46: ['游泳', '#599FA7'],
  47: ['乒乓球', '#7E8EAD'],
  48: ['网球', '#7E8EAD'],
  49: ['田径', '#748BA6'],
  50: ['传统力量训练', '#9381A6'],
  51: ['排球', '#7E8EAD'],
  52: ['步行', '#7D9B75'],
  53: ['水中健身', '#599FA7'],
  54: ['水球', '#599FA7'],
  55: ['水上运动', '#599FA7'],
  56: ['摔跤', '#9381A6'],
  57: ['瑜伽', '#9B8B9E'],
  58: ['芭蕾把杆训练', '#9B8B9E'],
  59: ['核心训练', '#9381A6'],
  60: ['越野滑雪', '#7E8EAD'],
  61: ['高山滑雪', '#7E8EAD'],
  62: ['柔韧性训练', '#9B8B9E'],
  63: ['高强度间歇训练', '#9381A6'],
  64: ['跳绳', '#748BA6'],
  65: ['自由搏击', '#9381A6'],
  66: ['普拉提', '#9B8B9E'],
  67: ['单板滑雪', '#7E8EAD'],
  68: ['爬楼梯', '#9381A6'],
  69: ['踏板训练', '#9381A6'],
  70: ['轮椅步行配速', '#7D9B75'],
  71: ['轮椅跑步配速', '#748BA6'],
  72: ['太极拳', '#9B8B9E'],
  73: ['混合有氧训练', '#7E8EAD'],
  74: ['手摇自行车', '#5A8E9A'],
  75: ['飞盘运动', '#7E8EAD'],
  76: ['健身游戏', '#7D9B75'],
  77: ['有氧舞蹈', '#9B8B9E'],
  78: ['社交舞蹈', '#9B8B9E'],
  79: ['匹克球', '#7E8EAD'],
  80: ['整理放松', '#9B8B9E'],
  82: ['铁人三项', '#7E8EAD'],
  83: ['转换段', '#89929F'],
  84: ['水下潜水', '#599FA7'],
  2998: ['休息', '#89929F'],
  2999: ['组合训练', '#89929F'],
  3000: ['其他训练', '#89929F'],
};
export function workoutLabel(type: number): string { return TYPES[type]?.[0] ?? `未知训练（${type}）`; }
export function workoutColor(type: number): string { return TYPES[type]?.[1] ?? '#89929F'; }

export interface WorkoutBand {
  t0: number;
  t1: number;
  lane: number;
  /** Overflow bands hold every hidden record, never merge their identity. */
  workouts: Workout[];
  overflow: boolean;
}

export function workoutBands(value: unknown, t0: number, t1: number): WorkoutBand[] {
  if (!Array.isArray(value) || !Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return [];
  const unique = new Map<string, Workout>();
  for (const row of value) {
    if (!isWorkout(row) || row.startTs * 1000 >= t1 || row.endTs * 1000 <= t0) continue;
    const id = row.uuid.toLowerCase();
    if (!unique.has(id) || unique.get(id)!.syncedAt < row.syncedAt) unique.set(id, row);
  }
  const rows = [...unique.values()].sort((a, b) => a.startTs - b.startTs || a.endTs - b.endTs || a.uuid.localeCompare(b.uuid));
  const ends = [-Infinity, -Infinity];
  const bands: WorkoutBand[] = [];
  const hidden: Workout[] = [];
  for (const row of rows) {
    const start = Math.max(t0, row.startTs * 1000);
    const end = Math.min(t1, row.endTs * 1000);
    const lane = ends.findIndex(v => v <= start);
    if (lane < 0) { hidden.push(row); continue; }
    ends[lane] = end;
    bands.push({ t0: start, t1: end, lane, workouts: [row], overflow: false });
  }
  // Split overflow on every boundary: +N describes concurrent hidden records, not a whole-day count.
  const boundaries = [...new Set(hidden.flatMap(w => [Math.max(t0, w.startTs * 1000), Math.min(t1, w.endTs * 1000)]))].sort((a, b) => a - b);
  for (let i = 1; i < boundaries.length; i++) {
    const a = boundaries[i - 1], b = boundaries[i];
    const active = hidden.filter(w => w.startTs * 1000 < b && w.endTs * 1000 > a);
    if (active.length) bands.push({ t0: a, t1: b, lane: 1, workouts: active, overflow: true });
  }
  return bands;
}

export const WORKOUT_LANE_H = 17;
/** Bands occupy the bottom 36 px inside the existing HR grid; no new grid or chart. */
export function workoutBandRect(band: WorkoutBand, grid: { x: number; y: number; width: number; height: number }, startX: number, endX: number) {
  const x = Math.max(grid.x, startX), right = Math.min(grid.x + grid.width, endX);
  if (right <= x) return null;
  return { x, y: grid.y + grid.height - (2 - band.lane) * WORKOUT_LANE_H,
    width: right - x, height: WORKOUT_LANE_H - 2 };
}

export function workoutsAtPoint(
  bands: WorkoutBand[], grid: { x: number; y: number; width: number; height: number },
  x: number, y: number, pixelOf: (ms: number) => number, time: number,
): Workout[] | null {
  const hits = bands.filter(band => {
    const rect = workoutBandRect(band, grid, pixelOf(band.t0), pixelOf(band.t1));
    if (!rect) return false;
    const pad = Math.max(0, (12 - rect.width) / 2);
    return x >= rect.x - pad && x <= rect.x + rect.width + pad && y >= rect.y && y <= rect.y + rect.height;
  });
  if (!hits.length) return null;
  const all = bands.flatMap(band => band.workouts);
  const atTime = all.filter(w => w.startTs * 1000 <= time && w.endTs * 1000 > time);
  return [...new Map((atTime.length ? atTime : hits.flatMap(b => b.workouts)).map(w => [w.uuid, w])).values()];
}

/** Structural ECharts render arguments keep this pure module independent of its runtime. */
export function workoutSeries(bands: WorkoutBand[]): Record<string, unknown> {
  return {
    id: 'workouts', name: '_workouts', type: 'custom', xAxisIndex: 0, yAxisIndex: 0,
    animation: false, clip: true, z: 20, tooltip: { show: false },
    dimensions: ['start', 'end'], encode: { x: [0, 1], y: [] },
    data: bands.map(b => [b.t0, b.t1]),
    renderItem: (params: { dataIndex: number; coordSys: { x: number; y: number; width: number; height: number } }, api: { coord: (v: number[]) => number[] }) => {
      const band = bands[params.dataIndex];
      if (!band) return;
      const rect = workoutBandRect(band, params.coordSys, api.coord([band.t0, 0])[0], api.coord([band.t1, 0])[0]);
      if (!rect) return;
      // Overflow badges use only the rightmost part, leaving the second ordinary lane visible.
      const shape = band.overflow ? { ...rect, x: Math.max(rect.x, rect.x + rect.width - 32), width: Math.min(32, rect.width) } : rect;
      const text = band.overflow ? `+${band.workouts.length}` : workoutLabel(band.workouts[0].activityType);
      return { type: 'group', children: [
        { type: 'rect', shape, style: { fill: band.overflow ? '#64748B' : workoutColor(band.workouts[0].activityType), opacity: 0.92 }, cursor: 'pointer' },
        ...(shape.width >= (band.overflow ? 16 : text.length * 11 + 8) ? [{ type: 'text', silent: true, style: {
          text, x: shape.x + shape.width / 2, y: shape.y + shape.height / 2,
          fill: '#fff', font: '10px sans-serif', align: 'center', verticalAlign: 'middle',
        } }] : []),
      ] };
    },
  };
}
