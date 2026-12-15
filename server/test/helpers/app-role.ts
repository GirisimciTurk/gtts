import { CompanyPool } from "../../src/db/client.js";
import pg from "pg";

/**
 * Zaman Servisinin üretimdeki yetkileriyle bağlantı havuzu: her bağlantı `gtts_app` rolüne geçer (üretimde
 * gtts_app_user bu rolün üyesidir). Testler süper kullanıcıyla bağlanınca eksik GRANT'lar görünmez; uygulamayı ve
 * işleri bu havuzla kurun, test verisini ayrı (süper kullanıcı) havuzla yazın.
 */
export function appRolePool(connectionString: string): pg.Pool {
  return new CompanyPool({ connectionString, options: "-c role=gtts_app" });
}
