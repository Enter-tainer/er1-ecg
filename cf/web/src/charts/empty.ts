/**
 * 空态占位。dashboard_st.py `ech_empty`（第 611 行）的移植。
 *
 * 为什么要它：ECharts 收到结构不合法的 option 会**静默不渲染**（不建 canvas、不报错），
 * 表现就是整块空白，看起来像"没数据"。给一个结构合法的空态，至少能看出是"真的没数据"。
 */
import type { EcOption } from './theme';
import { EC_COL } from './theme';

export function emptyOption(msg = '无数据'): EcOption {
  return {
    animation: false,
    title: {
      text: msg,
      left: 'center',
      top: 'middle',
      textStyle: { color: EC_COL.mute, fontSize: 12 },
    },
    xAxis: { show: false },
    yAxis: { show: false },
    series: [],
  };
}

/** 出错时的 option：把错误原文画在图上，不让页面白屏 */
export function errorOption(msg: string): EcOption {
  return {
    animation: false,
    title: {
      text: '加载失败：' + msg,
      left: 'center',
      top: 'middle',
      textStyle: { color: '#B42318', fontSize: 12 },
    },
    xAxis: { show: false },
    yAxis: { show: false },
    series: [],
  };
}
