import { randomUUID } from "node:crypto";
import { CAPTURE_TOPIC, parseCapturedDelivery, type CapturedDelivery } from "@rewind/contracts";
import { checkFollows, writeRecording, type RecordingStorage } from "@rewind/recordings";
import { readTopic } from "@rewind/sdk/kafka";
import { Store, type Recording } from "@rewind/store";

export interface RecordOptions {
  service: string;
  brokers: string[];
  databaseUrl: string;
  storage: RecordingStorage;
}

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
  const store = await Store.connect(databaseUrl);
  try {
    await store.createTables();
    await store.addRecording(recording);
  } finally {
    await store.close();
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
