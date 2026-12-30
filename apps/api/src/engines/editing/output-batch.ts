/** All writers must settle before cleanup or removal of the render directory. */
export async function outputBatch(
  parallel: boolean, hd: () => Promise<void>, sd: () => Promise<void>,
  thumbnail: () => Promise<string | null>, cleanup: (thumbnail: string | null) => Promise<void>,
) {
  let image: string | null = null;
  try {
    if (!parallel) {
      await sd();
      await hd();
      return await thumbnail();
    }
    const tasks = [hd, sd, async () => { image = await thumbnail(); }];
    const results = await Promise.allSettled(tasks.map(async run => run()));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    return image;
  } catch (error) {
    await cleanup(image).catch(() => console.warn('Render output cleanup failed'));
    throw error;
  }
}
