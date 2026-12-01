/**
 * @peculiar/x509 giriş noktası. Kütüphane bağımlılık enjeksiyonu (tsyringe) için reflect
 * polyfill'ini ister ve yüklenmeden önce kurulmuş olmalıdır; bu yüzden x509 her yerde
 * doğrudan değil, bu modülden içe aktarılır.
 */
import "reflect-metadata";
import * as x509 from "@peculiar/x509";

x509.cryptoProvider.set(globalThis.crypto);

export { x509 };
