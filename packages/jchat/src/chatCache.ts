/**
 * The chats that the owner opened in this browser tab (change jchat-fast-open, D3). A chat that the owner
 * opens again shows at once from here, and the window then merges what changed on the box.
 *
 * The chats stay in the memory of the tab only. An admin can sign in to the desktop of an owner, and the
 * browser of the owner can be on a shared computer, so the text of a chat is never written to the storage
 * of the browser.
 */
export class ChatCache<T> {
  private readonly chats = new Map<string, T>();

  constructor(private readonly max = 10) {}

  /** The kept chat. Reading a chat makes it the newest, so it is the last to leave. */
  get(id: string): T | undefined {
    const chat = this.chats.get(id);
    if (chat === undefined) return undefined;
    this.chats.delete(id);
    this.chats.set(id, chat);
    return chat;
  }

  set(id: string, chat: T): void {
    this.chats.delete(id);
    this.chats.set(id, chat);
    while (this.chats.size > this.max) this.chats.delete(this.chats.keys().next().value as string);
  }

  delete(id: string): void {
    this.chats.delete(id);
  }

  get size(): number {
    return this.chats.size;
  }
}
