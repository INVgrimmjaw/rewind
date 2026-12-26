// The Kafka client is exported separately, as "@rewind/sdk/kafka". Loading it
// takes most of a service's start-up time, and a replay never uses it.
export type { Context, Db, Handler, ReceivedMessage } from "./handle.js";
export type { Redactions } from "./live.js";
export { createService, type Service, type ServiceOptions } from "./service.js";
