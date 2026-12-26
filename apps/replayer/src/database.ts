import pg from "pg";

/** A throwaway database that only its holder may use, until it is released. */
export class ReplayDatabase {
  readonly url: string;
  readonly client: pg.Client;
  #lost = false;

  private constructor(url: string, client: pg.Client) {
    this.url = url;
    this.client = client;
    // Without a listener, a lost connection would end the process.
    client.on("error", () => (this.#lost = true));
    client.on("end", () => (this.#lost = true));
  }

  /** The connection broke, and with it the claim. */
  get lost(): boolean {
    return this.#lost;
  }

  /** Claims the first database that nobody else is using. */
  static async claim(urls: readonly string[]): Promise<ReplayDatabase> {
    const taken: string[] = [];
    for (const url of urls) {
      const client = new pg.Client({ connectionString: url });
      const database = new ReplayDatabase(url, client);
      await client.connect();
      try {
        const { rows } = await client.query<{ name: string; free: boolean }>(
          `SELECT current_database() AS name,
                  pg_try_advisory_lock(hashtext('rewind-replay')) AS free`,
        );
        const { name, free } = rows[0]!;
        if (!name.startsWith("replay"))
          throw new Error(
            `Refusing to reset ${name}: a throwaway database's name starts with "replay"`,
          );
        if (free) return database;
        taken.push(name);
      } catch (error) {
        await client.end().catch(() => {});
        throw error;
      }
      await client.end();
    }
    throw new Error(`Another replay is using the database ${taken.join(", ")}`);
  }

  /** Leaves the role's own schema empty. Tables from earlier replays are dropped. */
  async reset(): Promise<void> {
    // A service that timed out may still hold a transaction open.
    await this.client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND usename = current_user AND pid <> pg_backend_pid()`,
    );
    const schema = pg.escapeIdentifier(this.client.user!);
    await this.client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
  }

  async release(): Promise<void> {
    await this.client.end().catch(() => {});
  }
}
