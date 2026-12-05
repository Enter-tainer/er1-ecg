import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import ts from 'typescript';

// Complete HKWorkoutActivityType SDK fixture, including deprecated and unavailable entries.
// 81 is intentionally undefined. Keep the fixture independent of production mappings.
const codes = [...Array.from({ length: 80 }, (_, i) => i + 1), 82, 83, 84, 2998, 2999, 3000];
const names = [
  '美式橄榄球', '射箭', '澳式橄榄球', '羽毛球', '棒球', '篮球', '保龄球', '拳击', '攀岩', '板球',
  '交叉训练', '冰壶', '骑行', '舞蹈', '舞蹈健身', '椭圆机', '马术', '击剑', '钓鱼', '功能性力量训练',
  '高尔夫', '体操', '手球', '徒步', '曲棍球', '狩猎', '长曲棍球', '武术', '身心训练', '混合代谢有氧训练',
  '桨类运动', '体能游戏', '准备与恢复', '美式壁球', '划船', '英式橄榄球', '跑步', '帆船', '滑冰与滑轮运动', '雪上运动',
  '足球', '垒球', '壁球', '爬楼机', '冲浪', '游泳', '乒乓球', '网球', '田径', '传统力量训练',
  '排球', '步行', '水中健身', '水球', '水上运动', '摔跤', '瑜伽', '芭蕾把杆训练', '核心训练', '越野滑雪',
  '高山滑雪', '柔韧性训练', '高强度间歇训练', '跳绳', '自由搏击', '普拉提', '单板滑雪', '爬楼梯', '踏板训练', '轮椅步行配速',
  '轮椅跑步配速', '太极拳', '混合有氧训练', '手摇自行车', '飞盘运动', '健身游戏', '有氧舞蹈', '社交舞蹈', '匹克球', '整理放松',
  '铁人三项', '转换段', '水下潜水', '休息', '组合训练', '其他训练',
];
const modules = new Map();
function load(name) {
  const path = resolve(import.meta.dirname, '..', name);
  if (modules.has(path)) return modules.get(path);
  const exports = {};
  modules.set(path, exports);
  const { outputText } = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  new Function('require', 'exports', outputText)(name => load(resolve(dirname(path), name + '.ts')), exports);
  return exports;
}
const { workoutLabel, workoutColor } = load('src/charts/workout.ts');

test('every SDK workout type has its full Chinese label and a valid color', () => {
  assert.equal(codes.length, 86);
  assert.equal(names.length, codes.length);
  for (const [i, code] of codes.entries()) {
    assert.equal(workoutLabel(code), names[i], `HKWorkoutActivityType ${code}`);
    assert.match(workoutColor(code), /^#[0-9A-F]{6}$/i, `color ${code}`);
  }
});

test('unknown types stay distinct from the known Other type', () => {
  for (const code of [0, 81, 85, 99999]) {
    assert.equal(workoutLabel(code), `未知训练（${code}）`);
    assert.equal(workoutColor(code), '#89929F');
  }
  assert.equal(workoutLabel(3000), '其他训练');
});

test('iOS title mapping covers exactly the SDK values and agrees with Web', () => {
  const swift = readFileSync(resolve(import.meta.dirname, '../../../ios/app/WorkoutSyncState.swift'), 'utf8');
  const entries = [...swift.matchAll(/case (\d+): return "([^"]+)"/g)].map(m => [Number(m[1]), m[2]]);
  assert.deepEqual(entries.map(([code]) => code), codes);
  for (const [code, name] of entries) assert.equal(name, workoutLabel(code), `cross-platform label ${code}`);
  assert.ok(swift.includes('default: return "未知训练（\\(activityType)）"'));
});
