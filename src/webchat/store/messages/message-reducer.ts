import { IMessage, IStreamingMessage, IUserMessage } from "../../../common/interfaces/message";
import { IMessageEvent } from "../../../common/interfaces/event";
import { generateRandomId, isAnimatedRichBotMessage, isTextOnlyEscapeSequence } from "./helper";

export interface MessageState {
	messageHistory: (IMessage | IMessageEvent)[];
	visibleOutputMessages: string[];
	currentlyAnimatingId: string | null;
	/**
	 * True once RESET_STATE restored a non-empty persisted history (a page
	 * reload continuing a stored conversation). Set only there — it is the
	 * one signal that cannot be confused with a brand-new conversation's
	 * auto-injected message, which lands in `messageHistory` in the same
	 * React commit as the first connect. Read by the AI-agent notice
	 * (CGY-3519) to stay silent on reloads.
	 */
	hasRestoredPersistedHistory?: boolean;
	/**
	 * True once SET_PREV_STATE loaded a conversation for a session switch. Tells
	 * RESET_STATE that the history already holds the stored conversation.
	 */
	hasSwitchedConversation?: boolean;
}

const initialState: MessageState = {
	messageHistory: [],
	visibleOutputMessages: [],
	currentlyAnimatingId: null,
	hasRestoredPersistedHistory: false,
};

const ADD_MESSAGE = "ADD_MESSAGE";
export const addMessage = (message: IMessage, unseen?: boolean) => ({
	type: ADD_MESSAGE as "ADD_MESSAGE",
	message,
	unseen,
});
export type AddMessageAction = ReturnType<typeof addMessage>;

const ADD_MESSAGE_EVENT = "ADD_MESSAGE_EVENT";
export const addMessageEvent = (event: IMessageEvent) => ({
	type: ADD_MESSAGE_EVENT as "ADD_MESSAGE_EVENT",
	event,
});
export type AddMessageEventAction = ReturnType<typeof addMessageEvent>;

const SET_MESSAGE_ANIMATED = "SET_MESSAGE_ANIMATED";
export const setMessageAnimated = (
	messageId: string,
	animationState: IStreamingMessage["animationState"],
) => ({
	type: SET_MESSAGE_ANIMATED as "SET_MESSAGE_ANIMATED",
	messageId,
	animationState,
});
export type SetMessageAnimatedAction = ReturnType<typeof setMessageAnimated>;

const CLEAR_MESSAGES = "CLEAR_MESSAGES" as const;
export const clearMessages = () => ({
	type: CLEAR_MESSAGES,
});
export type ClearMessagesAction = ReturnType<typeof clearMessages>;

const FINISH_OPEN_STREAMS = "FINISH_OPEN_STREAMS" as const;
/** The bot finished its turn (socket "finalPing"): no open stream gets more chunks. */
export const finishOpenStreamsAction = () => ({
	type: FINISH_OPEN_STREAMS,
});
export type FinishOpenStreamsAction = ReturnType<typeof finishOpenStreamsAction>;

interface CognigyData {
	_messageId?: string;
	_finishReason?: string;
}

// Helper to get message ID from message
const getMessageId = (message: IMessage) => {
	return (message.data?._cognigy as CognigyData)?._messageId;
};

// Helper to get finishReason from message
// If there is no messageId, we are not streaming, so the message is always finished and finishReason is "stop"
const getFinishReason = (message: IMessage, messageId?: string) => {
	return messageId ? (message.data?._cognigy as CognigyData)?._finishReason : "stop";
};

/**
 * Marks streamed bot messages that never got a `_finishReason` as finished, except the
 * stream `continuingStreamId` belongs to.
 *
 * A streamed message reports "done" only once its finish reason arrives, and progressive
 * rendering holds back every later output until then. A sender that omits the finish
 * chunk (AI Agent v2 does, CGY-51570) would hide the rest of the conversation. When an
 * output that is not part of that stream arrives, or the turn ends ("finalPing"), the
 * stream is over.
 */
const finishOpenStreams = (
	messageHistory: MessageState["messageHistory"],
	continuingStreamId?: string,
) => {
	let changed = false;
	const history = messageHistory.map(message => {
		const isOpenStream =
			(message.source === "bot" || message.source === "engagement") &&
			"finishReason" in message &&
			!message.finishReason &&
			message.id !== continuingStreamId;
		if (!isOpenStream) return message;

		changed = true;
		return { ...message, finishReason: "stop" };
	});
	return changed ? history : messageHistory;
};

// Helper to determine if a message is a plugin message
const isPluginMessage = (message: IMessage) => {
	return !!message.data?._plugin;
};

// Helper to determine if a message should be set as the currently animating message
const shouldSetAsAnimating = (
	nextAnimatingId: string | null,
	newMessage: IMessage,
	isEngagementMessageHidden: boolean,
) => {
	return (
		!nextAnimatingId &&
		!(newMessage.source === "engagement" && isEngagementMessageHidden) &&
		!isPluginMessage(newMessage)
	);
};

// slice of the store state that contains the info about streaming mode and teaserMessage, to avoid circular dependency
type ConfigState = {
	settings?: {
		behavior?: {
			collateStreamedOutputs?: boolean;
			progressiveMessageRendering?: boolean;
		};
		teaserMessage?: {
			showInChat?: boolean;
		};
	};
};

export const createMessageReducer = (getState: () => { config: ConfigState }) => {
	return (
		state: MessageState = initialState,
		action:
			| AddMessageAction
			| AddMessageEventAction
			| SetMessageAnimatedAction
			| ClearMessagesAction
			| FinishOpenStreamsAction,
	) => {
		switch (action.type) {
			case "ADD_MESSAGE_EVENT": {
				return {
					...state,
					messageHistory: [...state.messageHistory, action.event],
				};
			}
			case "ADD_MESSAGE": {
				const newMessage = action.message;

				const isOutputCollationEnabled =
					getState().config?.settings?.behavior?.collateStreamedOutputs;
				const isprogressiveMessageRenderingEnabled =
					getState().config?.settings?.behavior?.progressiveMessageRendering;
				const isEngagementMessageHidden =
					getState().config?.settings?.teaserMessage?.showInChat === false;

				// Any output that does not continue an open stream ends it (see finishOpenStreams).
				if (newMessage.source !== "user") {
					const messageHistory = finishOpenStreams(
						state.messageHistory,
						isOutputCollationEnabled ? getMessageId(newMessage) : undefined,
					);
					if (messageHistory !== state.messageHistory)
						state = { ...state, messageHistory };
				}

				if (
					(!isOutputCollationEnabled && !isprogressiveMessageRenderingEnabled) ||
					(newMessage.source !== "bot" && newMessage.source !== "engagement")
				) {
					return {
						...state,
						messageHistory: [...state.messageHistory, newMessage],
					};
				}

				const visibleOutputMessages = state.visibleOutputMessages;
				let newMessageId = getMessageId(newMessage);
				let nextAnimatingId = state.currentlyAnimatingId;

				// If message doesn't have text, still add an ID.
				// Check if the message is an animated bot message (e.g. Text with Quick Replies) and set the animationState accordingly
				// if there is a messageId, it means the message was a streaming message that was finished and will be handled further below
				if (!newMessage.text && !newMessageId) {
					const isAnimated = isAnimatedRichBotMessage(newMessage as IStreamingMessage);

					const newMessageId = generateRandomId();

					if (!state.currentlyAnimatingId) {
						visibleOutputMessages.push(newMessageId as string);
					}

					const shouldAnimate = shouldSetAsAnimating(
						nextAnimatingId,
						newMessage,
						isEngagementMessageHidden,
					);
					if (shouldAnimate) {
						nextAnimatingId = isAnimated ? newMessageId : null;
					}

					return {
						...state,
						messageHistory: [
							...state.messageHistory,
							{
								...newMessage,
								id: newMessageId,
								animationState: isAnimated ? "start" : "done",
								finishReason: "stop",
							},
						],
						visibleOutputMessages,
						currentlyAnimatingId: nextAnimatingId,
					};
				}

				// Find existing message with same ID if we're collating outputs
				let messageIndex = -1;
				if (isOutputCollationEnabled && newMessageId) {
					messageIndex = state.messageHistory.findIndex(msg => {
						if ("text" in msg) {
							const msgId = getMessageId(msg as IMessage);
							if (msgId) {
								return msgId === newMessageId;
							}
						}
						return false;
					});
				}

				const finishReason = getFinishReason(newMessage, newMessageId);

				// When collation is disabled each single chunk of message coming from endpoint is treated as a separate message with its own message id
				if (!newMessageId || !isOutputCollationEnabled) {
					newMessageId = generateRandomId();
				}

				const shouldAnimate = shouldSetAsAnimating(
					nextAnimatingId,
					newMessage,
					isEngagementMessageHidden,
				);
				if (shouldAnimate) {
					nextAnimatingId = newMessageId;
				}

				// If no matching message and the message has no text or message just has escape sequences, we discard the message
				if (
					messageIndex === -1 &&
					(!newMessage.text || isTextOnlyEscapeSequence(newMessage.text))
				) {
					return state;
				}

				// If no matching message, create new with array
				if (messageIndex === -1) {
					if (!state.currentlyAnimatingId) {
						visibleOutputMessages.push(newMessageId as string);
					}

					// break string into chunks on new lines so that markdown is evaluated while a long text is animated
					const textChunks = (newMessage.text as string)
						.split(/(\n)/)
						.filter(chunk => chunk.length > 0);

					return {
						...state,
						messageHistory: [
							...state.messageHistory,
							{
								...newMessage,
								text: textChunks,
								id: newMessageId,
								animationState: "start",
								// Finish reason stop means the message is generated and it will start rendering
								finishReason: isOutputCollationEnabled ? finishReason : "stop",
							},
						],
						visibleOutputMessages,
						currentlyAnimatingId: nextAnimatingId,
					};
				}

				/*
				 ** From here on, we are only handling a streaming message that has already been added to the messageHistory
				 */

				// Get existing message
				const existingMessage = state.messageHistory[messageIndex] as IStreamingMessage;
				const newMessageHistory = [...state.messageHistory];

				// A finish-only chunk (no text) just marks the streaming message as finished.
				// A chunk with text and a finishReason is appended below, so its text is not lost.
				if (finishReason && !newMessage.text) {
					newMessageHistory[messageIndex] = {
						...existingMessage,
						finishReason,
					};
					return {
						...state,
						messageHistory: newMessageHistory,
					};
				}

				// Convert existing text to array if needed
				const existingText = Array.isArray(existingMessage.text)
					? existingMessage.text
					: [existingMessage.text];

				// reset animation state
				let nextAnimationState: IStreamingMessage["animationState"] = "start";

				// if the message was exited, keep it exited
				if (existingMessage.animationState === "exited") {
					nextAnimationState = "exited";
				}

				// if the streaming message is empty, keep the animation state of the existing message, since the empty message just streams the finishReason
				if (!newMessage.text) {
					nextAnimationState = existingMessage.animationState;
				}

				// Append new chunk
				newMessageHistory[messageIndex] = {
					...existingMessage,
					text: [...existingText, newMessage.text as string],
					animationState: nextAnimationState,
					// A chunk arriving after finishOpenStreams closed this stream must not reopen it.
					finishReason: finishReason || existingMessage.finishReason,
				} as IMessage;

				return {
					...state,
					messageHistory: newMessageHistory,
				};
			}

			case "SET_MESSAGE_ANIMATED": {
				const messageIndex = state.messageHistory.findIndex(
					message => "id" in message && message.id === action.messageId,
				);
				if (messageIndex === -1) return state;

				// Create a new Set to deduplicate messages while maintaining order
				const visibleMessagesSet = new Set(state.visibleOutputMessages);

				let currentlyAnimatingId = state.currentlyAnimatingId;

				// Find the next message that should be animated
				if (action.animationState === "done" || action.animationState === "exited") {
					let nextAnimatingMessageFound = false;

					for (let i = messageIndex + 1; i < state.messageHistory.length; i++) {
						const message = state.messageHistory[i];
						if (
							(message.source === "bot" || message.source === "engagement") &&
							"id" in message
						) {
							visibleMessagesSet.add(message.id as string);

							// If we find a message that should be animated (state is "start")
							if (message.animationState === "start" && !nextAnimatingMessageFound) {
								currentlyAnimatingId = message.id as string;
								nextAnimatingMessageFound = true;
								break;
							}
						}
					}

					// If we didn't find a next message to animate, clear the animating ID
					if (!nextAnimatingMessageFound) {
						currentlyAnimatingId = null;
					}
				}

				// Convert Set back to array while maintaining order from messageHistory
				const newVisibleOutputMessages = state.messageHistory
					.filter(
						message => "id" in message && visibleMessagesSet.has(message.id as string),
					)
					.map(message => ("id" in message ? message.id : "")) as string[];

				return {
					...state,
					messageHistory: state.messageHistory.map(message => {
						if ("id" in message && message.id === action.messageId) {
							return { ...message, animationState: action.animationState };
						}
						return message;
					}),
					visibleOutputMessages: newVisibleOutputMessages,
					currentlyAnimatingId,
				};
			}
			case FINISH_OPEN_STREAMS: {
				// Without this, the last stream of a turn stays open until the next output,
				// and the screen reader announces nothing until then (WCAG 4.1.3).
				const messageHistory = finishOpenStreams(state.messageHistory);
				return messageHistory === state.messageHistory
					? state
					: { ...state, messageHistory };
			}
			case CLEAR_MESSAGES: {
				return {
					...state,
					messageHistory: [],
				};
			}
			default:
				return state;
		}
	};
};
