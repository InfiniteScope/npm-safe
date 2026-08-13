/**
 * Token bucket rate limiter.
 *
 * Standalone utility — does not import from any other local module.
 */
// 令牌桶限流器：以固定的速率补充令牌，控制对外部服务（如 npm registry）的调用频率。
// 该模块为独立工具类，不依赖任何其他本地模块。

/** A pending consumer waiting in the FIFO queue. */
// 等待队列中的消费者：记录请求的令牌数量及对应的 resolve/reject 回调。
interface PendingConsumer {
  /** Number of tokens requested. */
  count: number;
  /** Resolves the consumer's `consume()` promise once fulfilled. */
  resolve: () => void;
  /** Rejects the consumer's `consume()` promise on dispose. */
  reject: (error: Error) => void;
}

/**
 * Token bucket rate limiter using a continuous-refill token bucket.
 *
 * Tokens accumulate at `tokensPerSecond` up to a maximum of `maxBurst`.
 * `consume()` blocks until the requested number of tokens are available,
 * servicing concurrent callers in FIFO order.
 */
// 令牌桶实现：令牌以 tokensPerSecond 速率持续补充，最多累积到 maxBurst。
// consume() 在令牌不足时阻塞等待，并保证并发调用者按先进先出（FIFO）顺序获得服务。
export class TokenBucket {
  private readonly tokensPerSecond: number;
  private readonly maxBurst: number;

  /** Current number of available tokens (fractional allowed). */
  // 当前可用令牌数（允许为小数）。
  private available: number;
  /** Timestamp (ms) of the last refill computation. */
  // 上次补充令牌计算的时间戳（毫秒）。
  private lastRefillTime: number;

  /** FIFO queue of consumers waiting for tokens. */
  private readonly queue: PendingConsumer[] = [];
  /** Handle to the refill interval, or `null` when disposed. */
  private intervalId: ReturnType<typeof setInterval> | null;

  /**
   * @param tokensPerSecond - Rate of token refill (default: 5).
   * @param maxBurst - Maximum accumulated tokens (default: 10).
   */
  constructor(tokensPerSecond: number = 5, maxBurst: number = 10) {
    // 参数校验：补充速率与最大突发容量必须为正的有限数值，否则抛出异常。
    if (tokensPerSecond <= 0 || !Number.isFinite(tokensPerSecond)) {
      throw new RangeError(`tokensPerSecond must be a positive finite number, got: ${tokensPerSecond}`);
    }
    if (maxBurst <= 0 || !Number.isFinite(maxBurst)) {
      throw new RangeError(`maxBurst must be a positive finite number, got: ${maxBurst}`);
    }

    this.tokensPerSecond = tokensPerSecond;
    this.maxBurst = maxBurst;
    // Bucket starts full (full burst available immediately).
    // 初始状态：令牌桶装满，即一开始就可以立即使用完整的突发容量。
    this.available = maxBurst;
    this.lastRefillTime = Date.now();

    // 以 100ms 为粒度触发补充计算。实际补充量按真实流逝时间计算，
    // 因此定时器频率只影响延迟精度，不影响补充速率本身。
    // Refill tick at 100ms granularity. The actual refill amount is computed
    // from elapsed wall-clock time, so tick frequency only affects latency,
    // not the refill rate.
    this.intervalId = setInterval(() => this.refill(), 100);
    // Don't keep the Node.js event loop alive solely for this timer.
    // 对定时器调用 unref()，避免仅为该限流器而保持 Node.js 事件循环不退出。
    if (typeof this.intervalId === "object" && this.intervalId !== null && "unref" in this.intervalId) {
      (this.intervalId as { unref: () => void }).unref();
    }
  }

  /**
   * Refill tokens based on elapsed wall-clock time since the last refill,
   * then service as many queued consumers as possible in FIFO order.
   */
  private refill(): void {
    if (this.intervalId === null) {
      return;
    }

    const now = Date.now();
    // 根据距上次补充的真实时间计算应补充的令牌数。
    const elapsedSeconds = (now - this.lastRefillTime) / 1000;
    this.lastRefillTime = now;

    // 连续补充：基于真实时间累积小数令牌，但不超过最大容量。
    // Continuous refill: fractional tokens accumulate based on real time.
    this.available = Math.min(this.maxBurst, this.available + elapsedSeconds * this.tokensPerSecond);

    // 补充完成后尝试唤醒队列中等待的消费者。
    this.drainQueue();
  }

  /**
   * Fulfill queued consumers in FIFO order while tokens are sufficient.
   * A consumer whose requested `count` exceeds `maxBurst` is auto-allowed
   * (it would otherwise deadlock forever) and drains the bucket to zero.
   */
  private drainQueue(): void {
    // 按 FIFO 顺序逐个满足队列中的等待者，令牌不足即停止。
    while (this.queue.length > 0) {
      const next = this.queue[0];

      if (next.count > this.maxBurst) {
        // 边界情况：请求量超过桶容量，永远无法靠累积满足，
        // 直接放行并将桶内令牌清零，避免该请求永久死锁。
        // Edge case: request larger than capacity can never be satisfied
        // by accumulation. Auto-allow it and drain the bucket to zero.
        this.available = 0;
        this.queue.shift();
        next.resolve();
        continue;
      }

      if (this.available >= next.count) {
        // 令牌足够：扣减并弹出队首消费者。
        this.available -= next.count;
        this.queue.shift();
        next.resolve();
        continue;
      }

      // 队首令牌不足则停止排水，保证 FIFO 公平性，绝不越队。
      // Not enough tokens for the head of the queue; stop draining.
      // FIFO fairness: we never skip ahead.
      break;
    }
  }

  /**
   * Wait until `count` tokens are available, then consume them.
   *
   * Resolves immediately if enough tokens are available, otherwise waits
   * for refill. Concurrent callers are serviced in FIFO order.
   *
   * @param count - Number of tokens to consume (default: 1).
   */
  async consume(count: number = 1): Promise<void> {
    // 已释放的实例不允许再消费令牌。
    if (this.intervalId === null) {
      throw new Error("TokenBucket has been disposed");
    }
    // 校验请求数量必须是非负的有限数值。
    if (count < 0 || !Number.isFinite(count)) {
      throw new RangeError(`count must be a non-negative finite number, got: ${count}`);
    }
    // 请求 0 个令牌时直接返回，无需等待。
    if (count === 0) {
      return;
    }

    // 快路径：当前令牌充足，或请求量超过桶容量（超限请求直接放行）。
    // Fast path: enough tokens available right now.
    if (this.available >= count || count > this.maxBurst) {
      if (count > this.maxBurst) {
        // 超限请求直接放行，并将桶内令牌清零。
        // Auto-allow oversized request; drain bucket to zero.
        this.available = 0;
      } else {
        this.available -= count;
      }
      return;
    }

    // 慢路径：令牌不足，进入等待队列，待补充令牌后由 drainQueue 唤醒。
    // Slow path: enqueue and wait for refill to fulfill the request.
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ count, resolve, reject });
    });
  }

  /**
   * Try to consume tokens without waiting. Returns `true` if successful,
   * `false` if insufficient tokens are currently available.
   *
   * @param count - Number of tokens to consume (default: 1).
   */
  tryConsume(count: number = 1): boolean {
    // 已释放的实例一律返回 false。
    if (this.intervalId === null) {
      return false;
    }
    // 非法参数按失败处理。
    if (count < 0 || !Number.isFinite(count)) {
      return false;
    }
    // 请求 0 个令牌始终成功。
    if (count === 0) {
      return true;
    }

    // 超限请求直接放行，桶内令牌清零。
    // Oversized request: auto-allow, drain bucket to zero.
    if (count > this.maxBurst) {
      this.available = 0;
      return true;
    }

    // 令牌充足则扣减并返回成功，否则返回 false（不排队等待）。
    if (this.available >= count) {
      this.available -= count;
      return true;
    }

    return false;
  }

  /**
   * Get current bucket state.
   *
   * @returns An object with the current available tokens, the max burst
   * capacity, and the refill rate (tokens per second).
   */
  getStats(): { available: number; maxBurst: number; rate: number } {
    return {
      available: this.available,
      maxBurst: this.maxBurst,
      rate: this.tokensPerSecond,
    };
  }

  /**
   * Stop the refill timer and clean up. Any pending consumers are rejected
   * with an Error. Subsequent calls to `consume()` will reject and
   * `tryConsume()` will return `false`.
   */
  dispose(): void {
    // 停止补充定时器。
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    // 按 FIFO 顺序拒绝所有仍在等待的消费者。
    // Reject all pending consumers in FIFO order.
    while (this.queue.length > 0) {
      const pending = this.queue.shift()!;
      pending.reject(new Error("TokenBucket has been disposed"));
    }
  }
}