// A reason to end a task. Nothing is retried after one, because the arm or the
// box may not be where the task expects.
export class TaskError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
