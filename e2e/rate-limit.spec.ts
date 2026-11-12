import { test, expect } from "@playwright/test";

// The chat route answers a refused request with a 429 whose plain-text body is
// the message the user should see. The AI SDK surfaces a non-OK body as
// error.message, so this suite pins that contract end to end: route body in,
// visible banner out. /api/chat is mocked, so no keys or database are needed.

const BURST_MESSAGE =
  "You're sending messages faster than IDMR AI can answer them. Try again in 42 seconds.";

async function mockRefusal(page: import("@playwright/test").Page, body: string) {
  await page.route("**/api/chat", async (route) => {
    await route.fulfill({
      status: 429,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "42",
        "x-ratelimit-scope": "ip_minute",
      },
      body,
    });
  });
}

test("a refused request shows the server's message instead of failing silently", async ({
  page,
}) => {
  await mockRefusal(page, BURST_MESSAGE);
  await page.goto("/");

  await page.getByPlaceholder("Ask about IDMR teachings...").fill("Who is Yahshua?");
  await page.getByRole("button", { name: "Send" }).click();

  const banner = page.getByTestId("chat-error");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(BURST_MESSAGE);

  // The composer has to stay usable — a rate limit is a wait, not a dead end.
  // Send is disabled on an empty textarea, so retype before asserting: what is
  // being checked is that the failed request left no "loading" state behind.
  await page
    .getByPlaceholder("Ask about IDMR teachings...")
    .fill("Try that again");
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
});

test("the error banner can be dismissed", async ({ page }) => {
  await mockRefusal(page, BURST_MESSAGE);
  await page.goto("/");

  await page.getByPlaceholder("Ask about IDMR teachings...").fill("Who is Yahshua?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByTestId("chat-error")).toBeVisible();

  await page.getByRole("button", { name: "Dismiss error" }).click();
  await expect(page.getByTestId("chat-error")).toHaveCount(0);
});

test("an empty error body still produces a visible message", async ({ page }) => {
  await mockRefusal(page, "");
  await page.goto("/");

  await page.getByPlaceholder("Ask about IDMR teachings...").fill("Who is Yahshua?");
  await page.getByRole("button", { name: "Send" }).click();

  await expect(page.getByTestId("chat-error")).toContainText(
    "Something went wrong"
  );
});
