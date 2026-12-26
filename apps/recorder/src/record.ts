import { randomUUID } from "node:crypto";
import { CAPTURE_TOPIC, parseCapturedDelivery, type CapturedDelivery } from "@rewind/contracts";
import { checkFollows, writeRecording, type RecordingStorage } from "@rewind/recordings";
import { readTopic } from "@rewind/sdk/kafka";
import pg from "pg";

export interface RecordOptions {
  service: string;
  brokers: string[];
  databaseUrl: string;
  storage: RecordingStorage;
}

export interface Recording {
  id: string;
  service: string;
  uri: string;
  messageCount: number;
  firstSeq: number;
  lastSeq: number;
  startedAt: string;
  endedAt: string;
}

const schema = `
  CREATE TABLE IF NOT EXISTS recordings (
    id            text PRIMARY KEY,
    service       text NOT NULL,
    uri           text NOT NULL,
    message_count integer NOT NULL,
    first_seq     bigint NOT NULL,
    last_seq      bigint NOT NULL,
    started_at    timestamptz NOT NULL,
    ended_at      timestamptz NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
  )`;

/** Stores everything captured for one service so far as a new recording. */
export async function record({
  service,
  brokers,
  databaseUrl,
  storage,
}: RecordOptions): Promise<Recording> {
  const summary = summarise(service, capturesOf(service, readTopic(brokers, CAPTURE_TOPIC)));
  const id = `rec_${randomUUID()}`;
  const uri = await writeRecording(storage, `${id}.ndjson.gz`, summary.deliveries);
  const recording = { id, service, uri, ...summary.result() };

  // The file comes first, so every row points to a complete recording.
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(schema);
    await client.query(
      `INSERT INTO recordings
         (id, service, uri, message_count, first_seq, last_seq, started_at, ended_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        service,
        uri,
        recording.messageCount,
        recording.firstSeq,
        recording.lastSeq,
        recording.startedAt,
        recording.endedAt,
      ],
    );
  } finally {
    await client.end();
  }
  return recording;
}

/** Validates captures and keeps those of one service. */
export async function* capturesOf(
  service: string,
  values: AsyncIterable<unknown>,
): AsyncGenerator<CapturedDelivery> {
  let previous: CapturedDelivery | undefined;
  for await (const value of values) {
    const delivery = parseCapturedDelivery(value);
    if (delivery.service !== service) continue;
    checkFollows(previous, delivery);
    yield (previous = delivery);
  }
  if (!previous) throw new Error(`Nothing has been captured for ${service}`);
}

/** Collects the metadata while the deliveries stream past. */
export function summarise(service: string, source: AsyncIterable<CapturedDelivery>) {
  let first: CapturedDelivery | undefined;
  let last: CapturedDelivery | undefined;
  let messageCount = 0;
  async function* deliveries() {
    for await (const delivery of source) {
      first ??= delivery;
      last = delivery;
      messageCount++;
      yield delivery;
    }
  }
  return {
    deliveries: deliveries(),
    result() {
      if (!first || !last) throw new Error(`Nothing has been captured for ${service}`);
      return {
        messageCount,
        firstSeq: first.seq,
        lastSeq: last.seq,
        startedAt: first.receivedAt,
        endedAt: last.receivedAt,
      };
    },
  };
}
