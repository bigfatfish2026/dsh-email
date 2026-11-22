/**
 * dsh-email —— 外部通知命令（notifyCommand）的调用与失败处理
 *
 * 为什么单独一个文件：2026-11-16 定时同步发现新信，`notify.sh` 不见了（ENOENT），
 * 旧代码是 `execFile(cmd, [text], () => {})` —— 回调不看 error、也没人接 spawn 的
 * 'error'，结果推送静默失败，日志里一个字都没有，只能靠人发现「怎么没提醒」。
 *
 * 这里把「调外部命令」收成一个函数，三条出口都不吞：
 *
 *   · 成功：`{ok:true, stdout, stderr}`；
 *   · 失败：warn 里带 command、errno/code、signal、stderr 前 200 字，
 *     返回 `{ok:false, error, code, errno, command, stderr, signal}`；
 *   · execFile 自己同步抛（参数非法、命令为空）：同上，不往外冒。
 *
 * 超时上限默认 15s：推送脚本卡住不能把定时那一拍一起拖死。
 */
import { execFile as nodeExecFile } from 'node:child_process';

export const NOTIFY_TIMEOUT_MS = 15_000;
export const STDERR_HEAD = 200;

function messageOf(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

/** stderr 前 200 字，换行压成空格，方便一行日志看完。 */
export function stderrHead(stderr) {
  return String(stderr ?? '').replace(/\s+/g, ' ').trim().slice(0, STDERR_HEAD);
}

function failureOf({ command, error, stderr, logger }) {
  const code = typeof error?.code === 'string' ? error.code : String(error?.code ?? 'ERR');
  const errno = typeof error?.errno === 'number' ? error.errno : undefined;
  const signal = error?.signal ?? undefined;
  const head = stderrHead(stderr);
  const result = {
    ok: false,
    error: messageOf(error),
    code,
    errno,
    signal,
    command,
    stderr: head,
  };
  try {
    logger?.warn?.(
      `dsh-email: 通知命令失败 command=${command || '(空)'} errno=${errno ?? code}${signal ? ` signal=${signal}` : ''} stderr="${head}"`,
    );
  } catch {
    // 日志器自己抛错也不能从 execFile 回调里冒出去（那个位置没人接）
  }
  return result;
}


/**
 * 调外部命令，失败只记 warn 并返回结构化结果，**永不抛**。
 *
 * @param {{
 *   command: string,
 *   args?: string[],
 *   logger?: { warn?: Function, debug?: Function },
 *   execFile?: Function,
 *   timeoutMs?: number,
 * }} options
 * @returns {Promise<{ok:boolean, error?:string, code?:string, errno?:number, signal?:string, command?:string, stderr?:string, stdout?:string}>}
 */
export function runNotifyCommand(options = {}) {
  const command = options.command;
  const args = (options.args ?? []).map((one) => String(one));
  const logger = options.logger;
  const execFile = options.execFile ?? nodeExecFile;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : NOTIFY_TIMEOUT_MS;

  if (!command) {
    return Promise.resolve(
      failureOf({ command: '', error: new Error('没配 notifyCommand'), stderr: '', logger }),
    );
  }

  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child;
    const onDone = (error, stdout, stderr) => {
      if (settled) return;
      if (!error) {
        done({ ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        return;
      }
      done(failureOf({ command, error, stderr, logger }));
    };

    try {
      child = execFile(command, args, { timeout: timeoutMs, windowsHide: true }, onDone);
    } catch (error) {
      // 参数非法之类：execFile 会同步抛，这里也接住
      done(failureOf({ command, error, stderr: '', logger }));
      return;
    }

    // 某些实现下 'error' 事件早于回调到达；settled 保证只交一次结果。
    // 注意先判 settled 再组装失败结果——否则 failureOf 里的 warn 会记两次。
    child?.on?.('error', (error) => {
      if (settled) return;
      done(failureOf({ command, error, stderr: '', logger }));
    });
  });
}
