# krontab

设计哲学是极简：只在 match 的时候运行；不重跑、不重试、不补跑、不做进程管理，跑没跑由人看日志。

## 职责边界

- 每分钟 glob 一次脚本，读脚本顶部注释里的 5 段 cron，命中才 spawn。
- spawn 后 unref，不等待、不杀、不限制并发；任务跑多久、是否重叠，由任务自己负责。
- 脚本失败（崩溃、非 0 退出）不做告警，人工看脚本旁的日志。
- runner 自身的存活和单实例由 pm2 保证（fork 模式，不要用 `-i`）；代码里只保留启动时的单例检查。
- pm2 必须加 `--no-treekill`（或在 ecosystem 里写 `treekill: false`）：默认的 treekill 会在 restart/stop 时连正在跑的任务一起杀掉，且不会有 `[EXIT]` 日志。
- 不引入 adapter、wrapper、helper、兼容层；旧逻辑直接删。

## 脚本约定

- 只支持 分 时 日 月 周 五段。秒级（6 段）会被拒绝并记 Error，不会按前 5 段调度。
- 不足 5 段直接拒绝并记 Error（cron-parser 会自动补齐段数，必须先挡）。
- cron 写在文件头注释区（第一行到第一行正式代码之前，空行不截断）；.ts/.js 用 // 或 /** */，.sh 用 #。
  `/* */` 块内每行必须以 `*` 开头（社区与格式化工具的通行写法）；不带的会被当成正式代码，文件头到此结束。
- `@cronbegin` / `@cronend` 在整行任意位置匹配，包括说明文字；写错即拒绝整个文件——宁可不动也不误跑。
- `@cronutc <5 段>` 与 `@cron` 同义，但这一条按 UTC 解析；只作用于所在行，不影响其它行。UTC 无夏令时，用于对 DST 敏感的定时。
- 只有带 `@cron` 标记的行才算调度配置，标记后取 5 段，之后是说明文字；不合法的行静默忽略。
- 块外每条 `@cron` 独立调度，同一分钟命中几条就 spawn 几次（group=0）。
- `@cronbegin` / `@cronend` 块内是“或”：同一块命中多少条都只 spawn 一次（按 group 去重）。
  块嵌套、不成对时整个文件不调度，记 Error 日志。块内每行仍要写 `@cron`。
- 启动时检测 tsx：缺失只警告，.ts 回退到 node 直接跑（不保证所有语法可用）；.js/.sh 不受影响。
  检测只查 PATH、不执行 `--version`。
- 文件首行 shebang 优先于默认解释器（`#!/usr/bin/env node`、`#!/bin/bash -e` 等均可）。

## 上下文

- `src/context/` 产出 `cx`：配置校验与默认值、格式化器、`cx.log`、运行时映射 `cx.runtime`。
  `createContext()` 是唯一入口，`--list` 与调度共用同一个 `cx.runtime`，解释器不会出现两套答案。
- `src/types/config.ts` 只放类型（`UserCronjobConfig` / `CronjobContext`），不放实现。

## 日志

- 主日志：pm2 --log cronjob-runner/main.log（启动加 `--no-treekill`），即进程 stdout。
- 事件行格式：`<dtm> <TAG> <内容>`，TAG 为 `[INFO]` / `[WARN]` / `[ERROR]` / `[SPAWN]` / `[EXIT]` / `[DEBUG]`。
- 三个任务生命周期事件：
  - `[SPAWN] path=<相对路径> pid=<pid>`
  - `[EXIT] path=<相对路径> pid=<pid> code=<code> signal=<signal>`
  - `[ERROR] path=<相对路径> pid=<pid| -1> <error>`
- 任务日志：`<logDir>/<相对路径>.log`，append。pid 只出现在主日志，任务日志里不单独写。
- `[DEBUG]`（每轮的 Start / 耗时）目前默认输出。
- 日志由 cx.log 统一产出，底层可经 config.write 替换。

## 其它

- 不做重叠保护，不做失败重试，不做补跑。
- 漏跑只通知、不补跑：`cx.lastRun` 记录上一次运行的分钟，tick 时距上次超过一分钟就记 `[WARN] missed ...`，并调用 `onMissedRun`（可 async，不等待；抛错只记 Error）。启动和 `resume()` 之后第一次不算漏跑；同一分钟重复触发记 `[WARN] dup trigger` 并跳过。
