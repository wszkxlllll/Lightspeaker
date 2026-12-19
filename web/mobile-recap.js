/** Optional, stateless recap projection. It has no task authority. */
export function recapViewModel(snapshot) {
  const recap = snapshot?.recap;
  const blocked = !snapshot || snapshot.approval !== undefined || snapshot.controlPending === true;
  const progressText = typeof recap?.stage === "string" ? recap.stage.trim() : "";
  const previousAnswer = typeof recap?.previousAnswer === "string" ? recap.previousAnswer.trim() : "";
  return {
    taskId: typeof snapshot?.taskId === "string" ? snapshot.taskId : "",
    blocked,
    progressText,
    previousAnswer,
    sourceUrl: typeof recap?.sourceUrl === "string" ? recap.sourceUrl : undefined,
    showProgress: !blocked && Boolean(progressText),
    showPrevious: !blocked && Boolean(previousAnswer),
  };
}

export class MobileRecapProjection {
  #root;
  #progressButton;
  #previousButton;
  #summary;
  #current;
  #onProgress;
  #onPrevious;

  constructor({ root, progressButton, previousButton, summary, onProgress, onPrevious } = {}) {
    this.#root = root;
    this.#progressButton = progressButton;
    this.#previousButton = previousButton;
    this.#summary = summary;
    this.#onProgress = onProgress;
    this.#onPrevious = onPrevious;
    this.#progressButton?.addEventListener("click", () => { if (this.#current?.showProgress) this.#onProgress?.(this.#current); });
    this.#previousButton?.addEventListener("click", () => { if (this.#current?.showPrevious) this.#onPrevious?.(this.#current); });
  }

  render(snapshot) {
    this.#current = recapViewModel(snapshot);
    const model = this.#current;
    this.#root?.classList.toggle("hidden", !model.showProgress && !model.showPrevious);
    if (this.#progressButton) this.#progressButton.classList.toggle("hidden", !model.showProgress);
    if (this.#previousButton) this.#previousButton.classList.toggle("hidden", !model.showPrevious);
    if (this.#summary) {
      this.#summary.textContent = model.showPrevious ? model.previousAnswer : model.showProgress ? model.progressText : "";
      this.#summary.classList.toggle("hidden", !model.showPrevious && !model.showProgress);
    }
  }
}
