Make sure your reduced repro meets all of these items.

Check them individually
 * [ ] The repro actually still reproduces the original issue described to you
 * [ ] If you can, run `tsc --listFilesOnly`. There should be zero files coming from `node_modules` (minus tsc standard library files, these are OK)
 * [ ] Can anything else in the file be simplified or removed?
 * [ ] Comments should indicate any interesting edge case behavior you observed ("must be `T[]`, not `Array<T>`")
 * [ ] Run tsc with `--skipLibCheck false` to ensure you don't have red herring issues in declaration files you wrote