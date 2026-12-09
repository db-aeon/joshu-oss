/** Expected request/storage failures that the HTTP adapter can expose safely. */
export class CwmBackendError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "CwmBackendError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export class CwmInputError extends CwmBackendError {
  constructor(message: string, details?: unknown) {
    super(400, "INVALID_CWM_REQUEST", message, details);
    this.name = "CwmInputError";
  }
}

/** The media file itself is not usable: it is missing, empty, a link, or not of the kind. */
export class CwmMediaFileError extends CwmInputError {
  constructor(message: string) {
    super(message);
    this.name = "CwmMediaFileError";
  }
}

export class CwmBoardNotFoundError extends CwmBackendError {
  constructor(relativePath: string) {
    super(404, "CWM_BOARD_NOT_FOUND", `Excalidraw board not found: ${relativePath}`);
    this.name = "CwmBoardNotFoundError";
  }
}

/** The whiteboard has no media card with this id, or the media file of the media card is gone. */
export class CwmMediaNotFoundError extends CwmBackendError {
  constructor(code: "MEDIA_CARD_NOT_FOUND" | "MEDIA_FILE_MISSING", message: string, details?: unknown) {
    super(404, code, message, details);
    this.name = "CwmMediaNotFoundError";
  }
}

export class CwmConflictError extends CwmBackendError {
  constructor(message: string, details?: unknown) {
    super(409, "CWM_CONFLICT", message, details);
    this.name = "CwmConflictError";
  }
}

export class CwmStoreCorruptError extends CwmBackendError {
  constructor(message: string) {
    super(500, "CWM_STORE_CORRUPT", message);
    this.name = "CwmStoreCorruptError";
  }
}
