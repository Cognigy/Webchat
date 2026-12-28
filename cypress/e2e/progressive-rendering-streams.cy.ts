// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../support/index.d.ts" />

/**
 * Progressive rendering shows bot messages one at a time: the next one waits until the
 * current one reports "done", and a streamed message (chunks sharing
 * `_cognigy._messageId`) only reports "done" once its `_finishReason` arrives.
 *
 * AI Agent v2 sends its messages as chunks without `_finishReason` (CGY-51570). Webchat
 * must not hide the rest of the conversation behind such a stream (CGY-51571): an output
 * that does not continue the stream ends it, and so does the end of the turn ("finalPing").
 */

// Settings of the Cognigy.AI "Modern" style preset that matter here.
const modernPresetSettings = {
	settings: {
		layout: { enableInputCollation: true },
		behavior: {
			collateStreamedOutputs: true,
			progressiveMessageRendering: true,
		},
	},
};

// One chunk of a streamed message, as AI Agent v2 sends it on Webchat v3.
const receiveChunk = (messageId: string, text: string, finishReason?: string) =>
	cy.receiveMessage(text, {
		_cognigy: {
			_messageId: messageId,
			_preventTranscript: true,
			...(finishReason ? { _finishReason: finishReason } : {}),
		},
	});

// The part of the Webchat instance the tests use: the streamed messages in the store,
// and the socket client that emits the endpoint's events.
type WebchatWithStore = {
	store: {
		getState: () => {
			messages: { messageHistory: { id?: string; text: string[]; finishReason?: string }[] };
		};
	};
	client: { emit: (event: string, payload?: unknown) => void };
};

// The endpoint's end-of-turn event, sent after all outputs of a turn.
const receiveFinalPing = () =>
	cy.getWebchat().then(webchat => {
		(webchat as unknown as WebchatWithStore).client.emit("finalPing", { type: "regular" });
	});

const botMessages = () => cy.get("#webchatChatHistory .webchat-message-row.bot");
const liveRegion = () => cy.get("#webchatMessageContainerScreenReaderLiveRegion");

describe("Progressive rendering of streamed outputs", () => {
	beforeEach(() => {
		cy.visitWebchat();
		cy.initMockWebchat(modernPresetSettings).openWebchat().startConversation();
	});

	it("shows the next output after a stream that never gets a finish reason", () => {
		receiveChunk("stream-1", "Let me check that for you.");
		cy.receiveMessage("Your order ships today.");

		botMessages().should("have.length", 2);
		cy.contains("Let me check that for you.").should("be.visible");
		cy.contains("Your order ships today.").should("be.visible");
	});

	it("shows a whole AI Agent v2 turn: preamble, Tool Flow output, answer", () => {
		receiveChunk("preamble", "Let me check that for you.");
		cy.receiveMessage("Order 42 is on its way.");
		receiveChunk("answer", "Your order ships");
		receiveChunk("answer", " today.");

		botMessages().should("have.length", 3);
		cy.contains("Order 42 is on its way.").should("be.visible");
		cy.contains("Your order ships today.").should("be.visible");
	});

	it("shows the next turn's reply after an unfinished stream", () => {
		receiveChunk("turn-1", "Hello! How can I help?");
		cy.contains("Hello! How can I help?").should("be.visible");

		cy.get(".webchat-input-message-input").type("Where is my order?{enter}");
		receiveChunk("turn-2", "It ships today.");

		cy.contains("It ships today.").should("be.visible");
	});

	it("keeps the chunks of one stream in one bubble", () => {
		receiveChunk("stream-1", "First part,");
		receiveChunk("stream-1", " second part.");
		receiveChunk("stream-1", "", "stop");
		cy.receiveMessage("Next message");

		botMessages().should("have.length", 2);
		botMessages().first().should("contain.text", "First part, second part.");
		cy.contains("Next message").should("be.visible");
	});

	it("keeps the text of a chunk that also carries the finish reason", () => {
		receiveChunk("stream-1", "First part,");
		receiveChunk("stream-1", " last part.", "stop");
		cy.receiveMessage("Next message");

		botMessages().should("have.length", 2);
		botMessages().first().should("contain.text", "First part, last part.");
		cy.contains("Next message").should("be.visible");
	});

	it("does not reopen a stream when a late chunk arrives", () => {
		receiveChunk("stream-1", "Part one.");
		cy.receiveMessage("Interrupting output");
		receiveChunk("stream-1", " Late part.");

		// Checked before the next output, which would close a reopened stream again.
		cy.getWebchat().should(webchat => {
			const { messageHistory } = (webchat as unknown as WebchatWithStore).store.getState()
				.messages;
			const stream = messageHistory.find(message => message.id === "stream-1");
			expect(stream.text.join(""), "late chunk is appended").to.equal("Part one. Late part.");
			expect(stream.finishReason, "stream stays finished").to.equal("stop");
		});

		cy.receiveMessage("Final output");

		cy.contains("Interrupting output").should("be.visible");
		cy.contains("Final output").should("be.visible");
	});

	describe("Screen reader announcements", () => {
		// Every text the chat live region announces, in order. The region replaces its one
		// node per announcement, so each added node is one announcement. The first message of
		// a group of bot messages is announced with its sender: "Bot said: ...".
		let announcements: string[];
		// The live region identifies a message by its timestamp (ms). Two outputs received in
		// the same ms share one announcement, so the tests leave a few ms between outputs.
		const nextMs = () => cy.wait(5);
		beforeEach(() => {
			announcements = [];
			liveRegion().then($region => {
				new MutationObserver(records =>
					records.forEach(record =>
						record.addedNodes.forEach(node =>
							announcements.push(node.textContent ?? ""),
						),
					),
				).observe($region[0], { childList: true });
			});
		});

		it("announces the last reply of a turn when the turn ends", () => {
			receiveChunk("turn-1", "Hello! How can I help?");
			cy.contains("Hello! How can I help?").should("be.visible");
			// Wait past the live region's 100ms debounce: the open stream is not announced yet.
			cy.wait(500);
			cy.wrap(announcements).should("deep.equal", []);

			receiveFinalPing();

			cy.wrap(announcements).should("deep.equal", ["Bot said: Hello! How can I help?"]);
		});

		it("announces every reply of a turn, in order", () => {
			receiveChunk("preamble", "Let me check that for you.");
			nextMs();
			cy.receiveMessage("Order 42 is on its way.");
			nextMs();
			receiveChunk("answer", "It ships today.");
			receiveFinalPing();

			cy.wrap(announcements).should("deep.equal", [
				"Bot said: Let me check that for you.",
				"Order 42 is on its way.",
				"It ships today.",
			]);
		});

		it("announces the text a late chunk adds, and later outputs after it", () => {
			receiveChunk("stream-1", "Part one.");
			nextMs();
			cy.receiveMessage("Interrupting output");
			cy.wrap(announcements).should("deep.equal", [
				"Bot said: Part one.",
				"Interrupting output",
			]);

			receiveChunk("stream-1", " Late part.");
			cy.receiveMessage("Final output");

			cy.wrap(announcements).should("deep.equal", [
				"Bot said: Part one.",
				"Interrupting output",
				"Late part.",
				"Final output",
			]);
		});

		it("leaves finished streams unchanged on the end of the turn", () => {
			receiveChunk("stream-1", "Complete reply.", "stop");
			cy.wrap(announcements).should("deep.equal", ["Bot said: Complete reply."]);
			receiveFinalPing();

			cy.getWebchat().should(webchat => {
				const { messageHistory } = (webchat as unknown as WebchatWithStore).store.getState()
					.messages;
				const stream = messageHistory.find(message => message.id === "stream-1");
				expect(stream.finishReason).to.equal("stop");
			});
			cy.wait(500);
			cy.wrap(announcements).should("deep.equal", ["Bot said: Complete reply."]);
			botMessages().should("have.length", 1);
		});
	});

	describe("Accessibility (WCAG 2.2 AA)", () => {
		it("has no axe violations after a turn of streamed outputs", () => {
			receiveChunk("preamble", "Let me check that for you.");
			cy.receiveMessage("Order 42 is on its way.");
			receiveChunk("answer", "It ships today.");
			receiveFinalPing();
			cy.contains("It ships today.").should("be.visible");

			cy.checkA11yCompliance("[data-cognigy-webchat-root]");
		});
	});
});
