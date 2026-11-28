// Imported first by src/cli.ts, so this body runs before any other module is evaluated: libuv reads UV_THREADPOOL_SIZE when
// the pool is first used and never again. The pool (4 threads by default) is shared by every dns.lookup, async fs, zlib and
// crypto call in the process; the browsers' lookup gate (src/egress.ts, LOOKUPS_TOTAL) holds at most half of the 16 this makes.
process.env.UV_THREADPOOL_SIZE ??= "16";
