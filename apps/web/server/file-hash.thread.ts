// The checksum thread (see FileHashThread), started by file-hash.ts.
import { FileHashThread } from "./file-hash-thread";

declare const self: Worker;

FileHashThread.serve(self);
