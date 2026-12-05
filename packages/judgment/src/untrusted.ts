const REDACTED = '[UntrustedData]';

export class UntrustedData {
  readonly #text: string;

  private constructor(text: string) {
    this.#text = text;
  }

  static wrap(text: string): UntrustedData {
    return new UntrustedData(text);
  }

  static is(value: unknown): value is UntrustedData {
    return typeof value === 'object' && value !== null && #text in value;
  }

  reveal(): string {
    return this.#text;
  }

  get length(): number {
    return this.#text.length;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }
}
