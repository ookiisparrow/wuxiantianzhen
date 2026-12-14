declare const BROWSER_LOCK_BRAND: unique symbol;

export interface BrowserLockToken {
  readonly [BROWSER_LOCK_BRAND]: "BrowserLockToken";
  readonly opName: string;
  readonly acquiredAt: number;
}

export class BrowserSession {
  private readonly nowFn: () => number;
  private locked = false;
  private currentOp?: string;

  constructor(opts?: { nowFn?: () => number }) {
    this.nowFn = opts?.nowFn ?? Date.now;
  }

  isLocked(): boolean {
    return this.locked;
  }

  getCurrentOp(): string | undefined {
    return this.currentOp;
  }

  async runExclusive<T>(opName: string, fn: (token: BrowserLockToken) => Promise<T>): Promise<T> {
    if (this.locked) {
      throw new Error(
        `BROWSER_BUSY: 工作站浏览器正被任务「${this.currentOp ?? "unknown"}」独占，已拒绝并发操作（${opName}）`,
      );
    }
    this.locked = true;
    this.currentOp = opName;
    const token = Object.freeze({
      opName,
      acquiredAt: this.nowFn(),
    }) as BrowserLockToken;
    try {
      return await fn(token);
    } finally {
      this.locked = false;
      this.currentOp = undefined;
    }
  }
}
