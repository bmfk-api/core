import { Signal, Req } from "../signal/Signal";
import { BaseService } from "./BaseService";
import { logInfo, logError } from "./LogService";

// EventBus / CQRS
export const REQ_TIMEFRAME_TASK_ADD = new Req<ITimeframeTask, void>(undefined, "REQ_TIMEFRAME_TASK_ADD");
export const S_TIMEFRAME_TASK_EXECUTED = new Signal<ITimeframeTask>("S_TIMEFRAME_TASK_EXECUTED");

export interface ITimeframeTask<T = any> {
    name: string;
    start: number;
    params?: T;
    repeat: number;
    callback: (params?: T) => Promise<void>;
    executed: number;
    retries?: number;
    maxRetries?: number;
    processing?: boolean; // Флаг для предотвращения параллельного запуска одной задачи
    retryAt?: number; // После ошибки: когда повторить. `start` (план) при этом не сдвигается
}

/**
 * Tasks on a schedule: `REQ_TIMEFRAME_TASK_ADD` with `start` (epoch ms) and `repeat` (ms, 0 — once). A task that throws is
 * tried again up to `maxRetries` times (default 0), 10 s apart. Then a one-off task is dropped, a repeating one waits for
 * its next planned run: a night without a database doesn't end it. Stopping waits for the tasks that are running.
 */
export class TimeframeService extends BaseService {
    TICK_INTERVAL_MS = 1000;
    RETRY_DELAY_MS = 10_000;
    GRACE_WINDOW_MS = 30_000;

    tasks: ITimeframeTask<any>[] = [];
    private intervalId: any = 0;
    private running = new Set<Promise<void>>();

    // --- Утилиты ---
    static async wait(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
    // ---------------

    constructor() {
        super("TimeframeService");
    }

    async init() {
        await super.init(); // регистрирует finishService на остановку
        REQ_TIMEFRAME_TASK_ADD.listener = async (req) => {
            logInfo("Add task " + req.name);
            this.tasks.push({
                ...req,
                executed: 0,
                retries: 0,
                processing: false,
                retryAt: undefined
            });
        };

        this.intervalId = setInterval(() => {
            this.loop().catch(e => logError("Timeframe loop failed:", e));
        }, this.TICK_INTERVAL_MS);
    }

    async loop() {
        const now = Date.now();

        // Итерация идет по текущей ссылке на массив. 
        // Если массив обновится через filter в runTask, текущий цикл безопасно доработает.
        for (let i = 0; i < this.tasks.length; i++) {
            const task = this.tasks[i];
            if (!task) continue;

            if (task.retryAt !== undefined) {
                if (!task.processing && now >= task.retryAt) this.run(task);
                continue;
            }

            // 1. Нормализация времени для повторяющихся задач
            if (task.repeat && !task.processing && now > (task.start + this.GRACE_WINDOW_MS)) {
                const diff = now - task.start;
                const missedIntervals = Math.ceil(diff / task.repeat);
                task.start += missedIntervals * task.repeat;
                logInfo(`Task ${task.name} skipped and rescheduled to ${new Date(task.start).toLocaleTimeString()}`);
                continue;
            }

            // 2. Проверка условий запуска
            const isReady = now >= task.start;
            const isNotExecutedYet = !task.executed || task.executed < task.start;

            if (isReady && isNotExecutedYet && !task.processing) {
                if (now - task.start <= this.GRACE_WINDOW_MS) {
                    // Запуск асинхронно, цикл идет дальше
                    this.run(task);
                } else if (!task.repeat) {
                    // 3. Очистка "зомби-задач" (разовые задачи, безнадежно пропустившие свое окно)
                    logInfo(`One-off task ${task.name} missed grace window. Dropping.`);
                    task.executed = now;
                    this.tasks = this.tasks.filter(t => t !== task);
                }
            }
        }
    }

    private run(task: ITimeframeTask) {
        const p: Promise<void> = this.runTask(task).finally(() => this.running.delete(p));
        this.running.add(p);
    }

    // Ближайший плановый запуск после `now`: и повторы, и долгое выполнение оставляют расписание на месте.
    private static nextStart(task: ITimeframeTask, now: number): number {
        return task.start + task.repeat * (Math.max(0, Math.floor((now - task.start) / task.repeat)) + 1);
    }

    private async runTask(task: ITimeframeTask) {
        task.processing = true;
        task.retryAt = undefined;

        try {
            logInfo("Execute task ", task.name);
            
            await task.callback(task.params);
            
            task.executed = Date.now();
            task.retries = 0;
            logInfo("Executed task ", task.name);

            if (task.repeat) {
                // Защита от дрейфа времени: сдвигаем от планового старта
                task.start = TimeframeService.nextStart(task, task.executed);
            } else {
                // Удаление успешной разовой задачи
                this.tasks = this.tasks.filter(t => t !== task);
            }
            
        } catch (e) {
            logError(`Task ${task.name} error:`, e);
            task.retries = (task.retries || 0) + 1;
            
            if (task.retries <= (task.maxRetries ?? 0)) {
                // При ошибке даем фиксированную задержку перед следующим ретраем
                task.retryAt = Date.now() + this.RETRY_DELAY_MS;
            } else if (task.repeat) {
                task.executed = Date.now();
                task.start = TimeframeService.nextStart(task, task.executed);
                logError(`Task ${task.name} failed ${task.retries} time(s) in a row; the next planned run is at ${new Date(task.start).toISOString()}`);
                task.retries = 0;
            } else {
                logError(`Task ${task.name} failed too many times. Dropping.`);
                this.tasks = this.tasks.filter(t => t !== task);
            }
            return;
        } finally {
            task.processing = false;
        }
        // Задача выполнена: ошибка подписчика не должна запустить её ещё раз.
        try { S_TIMEFRAME_TASK_EXECUTED.invoke(task); }
        catch (e) { logError(`Task ${task.name}: a subscriber of S_TIMEFRAME_TASK_EXECUTED failed`, e); }
    }

    async finishService(): Promise<void> {
        clearInterval(this.intervalId);
        if (this.running.size) logInfo(`Stopping: waiting for ${this.running.size} running task(s)`);
        await Promise.all(this.running);
        await super.finishService();
    }
}
