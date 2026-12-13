/// Run one legacy embedding request on stdin and write the vectors to stdout.
pub fn worker() -> anyhow::Result<()> {
    mx_embedding::run_worker(
        |cache| Ok(cache.join(mx_embedding::MODEL)),
        mx_embedding::embed_candle,
    )
}
