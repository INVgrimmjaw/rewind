import { startWorker } from "@rewind/replayer";

// Stands in for a normal worker in the dead letter check of shrink-verify.ts. It
// always fails on the second half in the first round of ddmin.
await startWorker({
  replay: async (job, signal, replay) => {
    if (job.round === 3 && job.candidateIndex === 1) throw new Error("Failing on purpose");
    return replay(job, signal);
  },
});
