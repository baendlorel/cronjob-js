import type { CronjobContext } from '../types/config.js';
import { CronjobState } from '../consts.js';

export interface TaskController {
  /** 停止调度：清掉还没触发的定时器，状态置为 Stopped */
  stop: () => void;
  /** 暂停：定时器继续走，但到点不执行 */
  pause: () => void;
  /** 恢复 */
  resume: () => void;
}

/** 下一分钟边界（本地毫秒截断到分钟） */
const nextMinuteBoundary = (cx: CronjobContext, from: Date) => {
  const next = new Date(from.getTime() + 60000);
  next.setSeconds(0, 0);
  return next;
};

/** 不等待、不重试；同步抛错和 reject 都只记一条 Error，不能打断调度链 */
const fire = (cx: CronjobContext, label: string, call: (a: any) => void | Promise<void>, a: any) => {
  try {
    const ret = call(a);
    if (ret && typeof ret.catch === 'function') {
      ret.catch((e) => cx.log.err(label, e));
    }
  } catch (e) {
    cx.log.err(label, e);
  }
};

/**
 * 每分钟执行一次 fn，返回控制对象
 * - 状态全部放在 cx.jobState / cx.jobTimer / cx.lastRun 里，本函数不持有模块级状态
 * - 每次调度都重新读 cx.jobState，因此 stop/resume 在任意时刻都生效
 * - cx.lastRun 用来去重（同一分钟只跑一次）和发现漏跑（距上次超过一分钟）
 */
export function runTask(cx: CronjobContext, fn: (now: Date) => void | Promise<void>): TaskController {
  const schedule = () => {
    // 只有 Stopped 才停链；Paused 也要继续排，否则进程会在下一个边界自行退出
    if (cx.jobState === CronjobState.Stopped) {
      return;
    }

    const now = new Date();
    const nextMinute = nextMinuteBoundary(cx, now);
    const delta = nextMinute.getTime() - now.getTime();

    cx.jobTimer = setTimeout(() => {
      // 定时器已经触发，句柄作废；stop 时靠它判断是否还有待触发的定时器
      cx.jobTimer = null;

      // 到点时状态可能已经变了（stop）
      if (cx.jobState === CronjobState.Stopped) {
        return;
      }

      // 暂停期间定时器照常走，只是不执行；否则事件循环会空掉，进程在下一个分钟边界自行退出
      if (cx.jobState === CronjobState.Paused) {
        schedule();
        return;
      }

      //! 定时器可能早于边界触发，相当于等了但还没等到呢，再等一会
      if (Date.now() < nextMinute.getTime()) {
        schedule();
        return;
      }

      const noSecondDate = new Date();
      noSecondDate.setSeconds(0, 0);

      // 先排下一轮：fn 抛错或异步 reject 都不能打断调度链（否则整条链就断了）
      schedule();

      const lastRun = cx.lastRun;
      // 同一分钟已经跑过（时钟回拨等）：不重复跑
      if (noSecondDate.getTime() <= lastRun.getTime()) {
        cx.log.warn(`dup trigger ${cx.timeFormat.format(lastRun)}`);
        return;
      }
      cx.lastRun = noSecondDate;

      // 只用一条 Error 记录，不重试、不告警，等下一分钟即可
      fire(cx, `Task tick failed:`, fn, noSecondDate);

      // 0 表示还没跑过（启动或 resume 之后），不算漏跑
      // FIXME 这里有可能为负数吗
      const missed = lastRun.getTime() === 0 ? 0 : (noSecondDate.getTime() - lastRun.getTime()) / 60000 - 1;
      if (missed > 0) {
        cx.log.warn(`missed ${missed} minute(s) since ${cx.timeFormat.format(lastRun)}`);
        const onMissedRun = cx.onMissedRun;
        if (onMissedRun) {
          fire(cx, `onMissedRun failed:`, onMissedRun, { lastRun, now: noSecondDate, missed });
        }
      }
    }, delta);
  };

  schedule();

  return {
    stop() {
      if (cx.jobTimer) {
        clearTimeout(cx.jobTimer);
        cx.jobTimer = null;
      }
      cx.jobState = CronjobState.Stopped;
    },
    pause() {
      if (cx.jobState === CronjobState.Running) {
        cx.jobState = CronjobState.Paused;
      }
    },
    resume() {
      if (cx.jobState === CronjobState.Stopped) {
        return;
      }
      // 暂停期间 lastRun 不更新，恢复后的第一次运行不能算漏跑；对已在运行的重复 resume 不重置
      if (cx.jobState === CronjobState.Paused) {
        cx.lastRun = new Date(0);
      }
      cx.jobState = CronjobState.Running;
      // 暂停期间定时器没有停，所以这里只需要恢复状态即可；
      // 但如果定时器已经被外部清掉（jobTimer === null），重新排一次
      if (cx.jobTimer === null) {
        schedule();
      }
    },
  };
}
