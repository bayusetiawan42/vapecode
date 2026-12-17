export class OpenCodeAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OpenCodeAuthError'
  }
}
