import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  commentVideoId as video_id,
  connect,
  items,
  prefix,
  timeout,
  until,
  verifyAccount,
  writes,
  type Live,
} from "./live.ts";

/** Comments on the test account's own unlisted video, and deletes them again. */
describe.skipIf(!writes || !video_id)("live comments", () => {
  let live: Live;
  const posted: string[] = [];
  const read = async (name: string, args: object = {}) => {
    const result = await live.call(name, { video_id, ...args });
    return result.isError ? [] : items(result.structuredContent ?? {});
  };
  const comments = () => read("youtube_get_comments", { sort: "newest" });
  const remove = async (comment_id: string) => {
    await live.ok("youtube_delete_comment", { video_id, comment_id });
    posted.splice(posted.indexOf(comment_id), 1);
  };
  const add = async (args: object) => {
    const result = await live.ok("youtube_add_comment", { video_id, ...args });
    posted.push(result.comment_id as string);
    return result.comment_id as string;
  };

  beforeAll(async () => {
    live = await connect();
    await verifyAccount(live);
  }, timeout);
  afterAll(async () => {
    for (const id of [...posted].reverse()) await remove(id).catch(() => {});
    await live?.close();
  }, timeout);

  test(
    "a comment and its reply appear, and are gone once deleted",
    async () => {
      const text = `${prefix} <b>&amp; 한글 🙂\nsecond line`;
      const comment = await add({ text });
      const find = async () =>
        (await comments()).find((item) => item.comment_id === comment);
      expect(await until(async () => !!(await find()), 60)).toBe(true);
      const found = (await find())!;
      expect(found.text === text).toBe(true);
      expect(found.is_mine).toBe(true);
      expect(found.is_channel_owner).toBe(true);

      const reply = await add({ text: `${prefix} reply`, reply_to: comment });
      const replies = () =>
        read("youtube_get_comment_replies", { comment_id: comment });
      const listed = async () =>
        (await replies()).some((item) => item.comment_id === reply);
      expect(await until(listed, 60)).toBe(true);

      await remove(reply);
      expect(await until(async () => !(await listed()), 60)).toBe(true);
      expect(!!(await find())).toBe(true);
      await remove(comment);
      expect(await until(async () => !(await find()), 60)).toBe(true);
      const again = await live.call("youtube_delete_comment", {
        video_id,
        comment_id: comment,
      });
      expect(live.code(again)).toBe("COMMENT_NOT_FOUND");
    },
    timeout,
  );
});
