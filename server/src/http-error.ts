/** İstemciye `{ hata }` olarak dönen beklenen hata (uygulama hata yakalayıcısı çevirir). */
export class HttpError extends Error {
  constructor(
    readonly statusCode: 400 | 401 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}
