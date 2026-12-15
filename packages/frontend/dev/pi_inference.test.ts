import { assert, test } from "vitest";

import { piContext } from "./pi_inference";

const model = { api: "openai-codex-responses", provider: "openai-codex", id: "test" };

test("Pi receives the complete transcript, including paired tool calls and results", () => {
    const id = "call_123|fc_456";
    const { messages, tools } = piContext(
        {
            model: "stored-openrouter-model",
            stream: true,
            messages: [
                { role: "system", content: "Base prompt" },
                { role: "user", content: "Test the tool" },
                { role: "system", content: "Current context" },
                {
                    role: "assistant",
                    tool_calls: [
                        {
                            type: "function",
                            id,
                            function: { name: "contextExec", arguments: '{"code":"return 42"}' },
                        },
                    ],
                },
                { role: "tool", tool_call_id: id, content: '{"tag":"Ok","value":"42"}' },
            ],
            tools: [
                {
                    type: "function",
                    function: { name: "contextExec", description: "Test tool", parameters: {} },
                },
            ],
        },
        model,
    );
    assert.deepEqual(
        messages.map((message) => message.role),
        ["system", "user", "system", "assistant", "toolResult"],
    );
    assert.deepEqual(messages[3]?.content, [
        { type: "toolCall", id, name: "contextExec", arguments: { code: "return 42" } },
    ]);
    assert.equal(messages[4]?.role === "toolResult" && messages[4].toolCallId, id);
    assert.deepEqual(tools, [{ name: "contextExec", description: "Test tool", parameters: {} }]);
});

test("Pi bridge rejects non-CatColab tool definitions", () => {
    assert.throws(
        () =>
            piContext(
                {
                    model: "test",
                    stream: true,
                    messages: [],
                    tools: [{ type: "function", function: { name: "otherTool" } }],
                },
                model,
            ),
        "Unexpected tool declaration",
    );
});
