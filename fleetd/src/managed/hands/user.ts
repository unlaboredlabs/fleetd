// Calls on files as the user whose they are, by a process that is root's. The system then lets a call do what that user
// may and no more, whatever was put in its way, and what it makes is that user's from the start.
import { capabilities, clearGroups, setCapabilities, setFsGroup, setFsUser } from "./libc.ts";

/** Whose the files are. `sudo`: that user may become root, so nothing in the folders is kept from it. */
export type Owner = { uid: number; gid: number; sudo?: boolean };

/** To read, write and list whatever the rights say, and to change the rights of another's: bits of a process's rights. */
const PAST_RIGHTS = (1 << 1) | (1 << 2);
const FOR_ANOTHER = 1 << 3;

export class User {
  readonly #root = capabilities();
  readonly #plain: Uint32Array;
  readonly #past: Uint32Array;
  /** Who the process is for the system now. */
  #now: [uid: number, gid: number, rights: Uint32Array] = [0, 0, this.#root];

  constructor(readonly owner: Owner) {
    // Files of root's groups aren't this user's to read. A process with root's rights has no need of them.
    clearGroups();
    // setfsuid clears only filesystem caps, not CAP_SYS_RESOURCE. Drop effective caps too so writes as
    // the user cannot spend ext4's root reserve.
    this.#plain = this.#root.slice();
    this.#plain[0] = 0;
    this.#plain[3] = 0;
    this.#past = this.#root.slice();
    this.#past[0] = this.#root[1]! & (PAST_RIGHTS | (owner.sudo ? FOR_ANOTHER : 0));
    this.#past[3] = 0;
    if (this.as(() => setFsUser(-1) !== owner.uid || setFsGroup(-1) !== owner.gid)) throw new Error(`files can't be reached as the user ${owner.uid}`);
  }

  /** `work` waits for nothing: who the process is for the system is said for its thread, and only until `work` returns.
   * Then it is who it was before: root, or the one for whom this was part of something. With `past`, what the rights of
   * a file or folder keep from that user is done all the same. */
  as<T>(work: () => T, past = false, who: Pick<Owner, "uid" | "gid"> = this.owner): T {
    const before = this.#now;
    this.#be([who.uid, who.gid, past ? this.#past : this.#plain]);
    try {
      return work();
    } finally {
      this.#be(before);
    }
  }

  #be(now: [uid: number, gid: number, rights: Uint32Array]): void {
    const [uid, gid, rights] = now;
    // From one user to another takes root's rights in between.
    if (rights !== this.#root && this.#now[2] !== this.#root) setCapabilities(this.#root);
    this.#now = now;
    setFsGroup(gid);
    setFsUser(uid);
    setCapabilities(rights);
  }
}
