import { CommonActions, StackRouter } from "@react-navigation/routers";
import { expect, test } from "vitest";
import { returnToChat } from "./returnToChat";

test("opening an approval from Info leaves no stale Info behind the chat on Back", () => {
  const router = StackRouter({});
  const options = {
    routeNames: ["Home", "Chat", "ChatInfo"],
    routeParamList: {},
    routeGetIdList: { Chat: ({ params }: { params?: object }) => (params as { key: string }).key },
  };
  const key = "devbox/inventory";
  const info = router.getRehydratedState({ routes: [{ name: "Home" }, { name: "Chat", key: "original", params: { key } }, { name: "ChatInfo" }] }, options);
  const action = CommonActions.navigate(...returnToChat(key, { requestId: "pending" }));
  const approval = router.getStateForAction(info, action, options);
  if (approval?.stale !== false) throw new Error("Expected a navigation to the existing chat");
  expect(approval.routes[approval.index]).toMatchObject({ key: "original", params: { key, requestId: "pending" } });
  const back = router.getStateForAction(approval, CommonActions.goBack(), options)!;
  expect(back.routes).toEqual([info.routes[0]]);
});
