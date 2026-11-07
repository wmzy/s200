/**
 * Internal node-drain primitives shared across modules so no second copy
 * grows: `s200/node`'s graceful close, `s200/lifecycle`'s shutdown drain,
 * and the shard executor's child-realm drain all run the same skeleton —
 * stop accepting, reap idle keep-alive sockets continuously, hard-kill on
 * the deadline — and `s200/lifecycle`'s bun path and the shard
 * supervisor's unit stop (worker terminate / child SIGKILL after the
 * grace budget) run the settled/deadline/kill scaffolding through
 * {@link drainWithBudget} with their verbs injected. NOT a public entry —
 * the barrel does not re-export this module; import it relatively from
 * within src.
 *
 * @internal
 * @module
 */

/**
 * The raw-server surface the shared drain duck-types onto: node's
 * http/https servers carry every member, HTTP/2-over-TLS lacks the
 * connection reapers, and `s200/lifecycle`'s structural servers may carry
 * any subset — each call site degrades to what its server actually has.
 */
export type DrainedServer = {
  close?(callback?: (error?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
};

/** How a call site specializes the shared drain skeleton. */
export type DrainOptions = {
  /** Total budget before the hard kill. */
  readonly budgetMs: number;
  /** Replaces the node graceful start (`server.close(callback)` — the
   * callback settles once every connection has ended) for servers whose
   * graceful verb is something else — `s200/lifecycle`'s bun path:
   * `stop(false)`. A promise return settles on resolution or rejection,
   * anything else has nothing observable to await so it settles at once;
   * a throw means already stopped, which the skeleton's catch settles.
   * The idle reaper stays a node-path concern — it is skipped when this
   * is provided. */
  readonly gracefulStop?: (finish: (error?: Error | null) => void) => void;
  /** Extra destruction on the hard kill — `s200/node`'s upgraded-socket
   * and h2-session registries: `closeAllConnections()` cannot reach
   * sockets taken over by `'upgrade'`, and HTTP/2 sessions have no such
   * method at all. Receives the skeleton's settle for call sites whose
   * forced stop is itself terminal — bun's `stop()`, where no close
   * callback exists to settle the drain afterwards. */
  readonly onHardKill?: (finish: (error?: Error | null) => void) => void;
  /** Runs right after `close()` is issued — `s200/node`'s GOAWAY sweep
   * over persistent h2 sessions, which would otherwise hold close()'s
   * callback open until the client leaves. */
  readonly afterClose?: () => void;
  /** Observes the live hard-kill (armed at once) and its release (when
   * the drain settles) — `s200/lifecycle`'s second-signal switch: a
   * SIGTERM racing the drain invokes the kill instead of starting a
   * second drain. */
  readonly onKill?: (kill: (() => void) | undefined) => void;
  /** Settles the drain, receiving close()'s error when there is one —
   * call sites decide whether that rejects (`s200/node`) or is ignored
   * (lifecycle and the shard executor: a server refusing a second
   * `close()` is already drained). */
  readonly settle: (error?: Error | null) => void;
};

/** Idle-socket reap cadence while draining — fast enough that a response
 * finishing mid-drain does not wait the whole budget for its keep-alive
 * socket to be noticed, slow enough to be free. */
const reapCadenceMs = (budgetMs: number): number =>
  Math.max(1, Math.min(250, Math.floor(budgetMs / 20)));

/** The budgeted-stop scaffolding every drain/stop call site shares: a
 * one-shot settle guard, the escalation deadline, the kill switch handed
 * to `onKill` observers, and the graceful verb wrapped so a throw
 * settles the drain instead of escaping it. `drainHttpServer` layers the
 * server verbs (close callback, idle reaping, connection kill) on top;
 * the shard supervisor's unit stop layers the worker/child exit listener
 * and terminate/SIGKILL escalation on top.
 *
 * @internal
 */
export function drainWithBudget(options: {
  /** Total budget before the hard kill. */
  readonly budgetMs: number;
  /** The graceful verb — the skeleton's settle/finish it receives is
   * deadline-guarded and kill-switch-aware. */
  readonly gracefulStop: (finish: (error?: Error | null) => void) => void;
  /** Extra destruction on the hard kill; settles the drain when the
   * escalation itself is awaitable. */
  readonly onHardKill?: (finish: (error?: Error | null) => void) => void;
  /** Observes the live hard-kill (armed at once) and its release (when
   * the drain settles). */
  readonly onKill?: (kill: (() => void) | undefined) => void;
  /** Settles the drain. */
  readonly settle: (error?: Error | null) => void;
  /** Runs inside the one-shot finish, before the settle — call-site
   * cleanup like stopping an interval the drain had armed. */
  readonly afterSettle?: () => void;
}): { readonly settled: () => boolean } {
  const { budgetMs, gracefulStop, onHardKill, onKill, settle, afterSettle } = options;
  let done = false;
  const finish = (error?: Error | null): void => {
    if (done) {
      return;
    }
    done = true;
    afterSettle?.();
    clearTimeout(deadline);
    onKill?.(undefined);
    settle(error);
  };
  const hardKill = (): void => {
    onHardKill?.(finish);
  };
  const deadline = setTimeout(hardKill, budgetMs);
  onKill?.(hardKill);
  try {
    gracefulStop(finish);
  } catch (error) {
    // A stop verb refusing to run — or throwing — means the target is
    // already gone; settle rather than let it escape the drain.
    finish(error as Error);
  }
  return { settled: () => done };
}

/**
 * The drain skeleton itself: stop accepting new connections, destroy idle
 * keep-alive sockets now and whenever they go idle mid-drain (a one-shot
 * reap misses sockets whose response finishes mid-drain — they would hold
 * close()'s callback open until the deadline), and hard-kill on the
 * budget deadline. close()'s callback fires once every connection has
 * ended, so the last in-flight response landing settles the drain early.
 * A `gracefulStop` injection swaps the stop-accepting verb (and skips the
 * idle reaper); the settled/deadline/kill scaffolding is every call
 * site's either way — it lives in {@link drainWithBudget}.
 *
 * @internal
 */
export function drainHttpServer(server: DrainedServer, options: DrainOptions): void {
  const { budgetMs, gracefulStop, onHardKill, afterClose, onKill, settle } = options;
  let reaper: ReturnType<typeof setInterval> | undefined;
  const state = drainWithBudget({
    budgetMs,
    gracefulStop:
      gracefulStop !== undefined
        ? gracefulStop
        : // Stop accepting new connections. The callback fires once every
          // connection has ended — in-flight responses finish and their
          // sockets are reaped below.
          (finish) => {
            server.close?.((error) => finish(error));
            afterClose?.();
          },
    onHardKill: (finish) => {
      server.closeAllConnections?.();
      onHardKill?.(finish);
    },
    onKill,
    settle,
    afterSettle: () => {
      if (reaper !== undefined) {
        clearInterval(reaper);
      }
    },
  });
  if (!state.settled() && gracefulStop === undefined) {
    // Keep-alive sockets that go idle mid-drain (their response just
    // finished) would otherwise hold close()'s callback open until the
    // deadline — reap continuously, not once.
    server.closeIdleConnections?.();
    reaper = setInterval(() => server.closeIdleConnections?.(), reapCadenceMs(budgetMs));
  }
}
