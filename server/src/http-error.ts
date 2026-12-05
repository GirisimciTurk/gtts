/** İstemciye `{ hata }` olarak dönen beklenen hata (uygulama hata yakalayıcısı çevirir). */
export class HttpError extends Error {
  constructor(
    readonly statusCode: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 503,
    message: string,
  ) {
    super(message);
  }
}
