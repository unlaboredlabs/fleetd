// A test's own answer for a plug (src/plugs.ts), in place of the host service's: what a test of shared code needs of the
// service is said here, never written to the service's tables. The real answers have their own tests.
import { type Mock, spyOn } from "bun:test";

/** What the host service fills a plug with. */
type AnswerOf<P> = P extends { fill(answer: infer F extends (...args: never[]) => unknown): void } ? F : never;

/** `name` of `plugs`, a plug file as a whole (`import * as plugs`), answers `answer` until `using _ = standIn(…)` ends, or `mock.restore()`. */
export function standIn<M extends object, K extends keyof M>(plugs: M, name: K, answer: AnswerOf<M[K]>): Mock<AnswerOf<M[K]>> {
  return spyOn(plugs as Record<K, AnswerOf<M[K]>>, name).mockImplementation(answer as never) as unknown as Mock<AnswerOf<M[K]>>;
}
