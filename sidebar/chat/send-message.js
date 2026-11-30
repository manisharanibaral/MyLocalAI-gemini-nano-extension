// Sending a message and recording the reply.
"use strict";

// ===================== CHAT LOGIC =====================
async function sendMessage(text) {
  if (!text.trim() && !attachedImages.length) return;
  if (!activeBackend) return;
  // Busy answering or capturing: an expected case (e.g. a fast second Enter), so no error.
  if (panelState !== "idle") return;

  // Entered before the first await: a second Enter while the model reloads or the prompt is
  // measured must not send the same message again.
  setPanelState("generating");
  // Made with the state, not later: Stop or New chat while the model reloads must have
  // something to abort (sendMessageNow checks it before sending).
  abortController = new AbortController();
  try {
    await sendMessageNow(text);
  } finally {
    setPanelState("idle");
    modelSwitcher?.setDisabled(false);
    abortController = null;
    btnStop.classList.add("hidden");
    btnSend.classList.remove("hidden");
    updateSendButton();
    updateTokenInfo();
    scheduleIdleUnload();
  }
}

// Tells the model when the selection (or file) was cut, so it does not treat the start as the
// whole, and which file the text came from, so "this file" or "the PDF" makes sense to it.
function selectedContextBlock(text, cut, fileName = "", contextSource = fileName ? "file" : "selection") {
  const source = contextSourceDescription(contextSource, fileName);
  let label = fileName ? `Context (from ${source}):` : "Context:";
  if (cut) label = `Context (the first ${cut.kept} of ${cut.total} characters of ${source}):`;
  return `${label}\n"""\n${text}\n"""`;
}

// How the prompt names the context, so "this page" or "the PDF" makes sense to the model.
function contextSourceDescription(contextSource, name) {
  if (contextSource === "page") return `the web page "${name}"`;
  if (contextSource === "file") return `the file "${name}"`;
  return "the selected text";
}

async function sendMessageNow(text) {
  try {
    await ensureModelLoaded();
  } catch (err) {
    logError("Model reload failed:", err);
    hideStatus();
    welcomeScreen.classList.add("hidden");
    messagesEl.classList.remove("hidden");
    appendMessage("ai", `⚠️ Could not reload the model: ${err.message}`);
    return;
  }
  // Stopped (Stop, New chat) while the model reloaded: send nothing. The typed text stays.
  if (abortController.signal.aborted) return;

  const imagesToSend = attachedImages;
  const typedPrompt = text.trim() || (attachedImagesNote ? "Summarise this page." : "Describe this image.");
  const selectedText = currentContextText;
  const contextFile = currentContextFile;
  const contextSource = currentContextSource;
  const promptPreamble = [];
  if (selectedText) {
    promptPreamble.push(selectedContextBlock(selectedText, currentContextCut, contextFile, contextSource));
    // Clear context UI after using it
    clearContext();
  }
  if (attachedImagesNote) promptPreamble.push(attachedImagesNote);
  // extractTitle() relies on "User Question:" to title a chat with the typed text only.
  const finalPrompt = promptPreamble.length
    ? `${promptPreamble.join("\n\n")}\n\n${USER_QUESTION_MARKER}${typedPrompt}`
    : typedPrompt;

  if (await makeRoomInNano(finalPrompt, imagesToSend)) return;
  if (abortController.signal.aborted) return; // stopped while the prompt was measured

  // Show UI
  welcomeScreen.classList.add("hidden");
  messagesEl.classList.remove("hidden");

  // History keeps the exact prompt sent to the backend (so Ollama sees the selected text again);
  // selectedText is kept apart too, so the chat can show it above the question.
  const userMessage = { role: "user", content: finalPrompt };
  if (imagesToSend.length) userMessage.images = imagesToSend;
  if (selectedText) userMessage.selectedText = selectedText;
  if (contextFile) userMessage.contextFile = contextFile;
  // Only pages are marked: older saved chats have contextFile alone, which means a file.
  if (selectedText && contextSource === "page") userMessage.contextSource = "page";
  appendUserMessage(userMessage);
  chatHistory.push(userMessage);
  // The reply belongs to this chat even if the user starts or opens another one meanwhile.
  const chat = { id: currentSessionId, history: chatHistory };

  userInput.value = "";
  autoResizeInput();
  btnSend.disabled = true;
  modelSwitcher?.setDisabled(true);
  btnSend.classList.add("hidden");
  btnStop.classList.remove("hidden");

  // Clear images immediately from UI after sending
  clearAttachedImage();

  try {
    // All answers share the one AbortController made in sendMessage(), so Stop ends every
    // stream at once.
    const nanoSessions = activeBackend === "nano"
      ? await createNanoVariantSessions(getResponseCount())
      : null;
    const answerCount = nanoSessions ? nanoSessions.length : getResponseCount();
    const group = appendResponseGroup(answerCount);

    const results = await Promise.allSettled(group.bubbles.map((bubble, i) => {
      const stream = activeBackend === "nano"
        ? streamNano(finalPrompt, bubble, imagesToSend, nanoSessions[i])
        : isProviderActive()
          ? streamProvider(bubble, imagesToSend)
          : streamOllama(finalPrompt, bubble);
      return stream.finally(() => group.markDone(i));
    }));
    await recordResponses(group, results, chat);
    // Awaited so Send stays blocked: no new message while older ones are being summarised.
    await compactChatIfLarge(chat, abortController.signal);
    // Not awaited: learning runs after the reply and must never hold up the next message.
    if (text.trim()) learnFromMessage(text.trim(), chat.id);
  } catch (err) {
    // Only reached if setting up the reply fails; per-answer errors are shown in their tab.
    logError("Could not start the reply:", err);
    appendMessage("ai", `⚠️ Error: ${err.message}`);
    saveConversation(chat.id, chat.history);
  }
}

// Nano can't take a prompt bigger than its free context. Then the chat stays open: Nano gets
// a fresh session with the newest turns that still leave room for the prompt, and the message
// is sent. Returns true only when the prompt is too big even for an empty session.
async function makeRoomInNano(prompt, images) {
  const promptTokens = await measureNanoPrompt(prompt, images);
  const remaining = Math.max(0, nanoWindow() - nanoUsed());
  if (promptTokens === null || remaining === 0 || promptTokens <= remaining) return false;

  if (promptTokens > nanoEmptySessionRoom()) {
    welcomeScreen.classList.add("hidden");
    messagesEl.classList.remove("hidden");
    appendMessage("ai", `⚠️ This message is too long for Gemini Nano (~${promptTokens.toLocaleString()} tokens, at most ${nanoEmptySessionRoom().toLocaleString()} fit).\n\nShorten it or the selected context.`);
    return true;
  }
  await resetNanoChat();
  const memory = await restoreNanoContext(chatHistory, promptTokens);
  nanoContextTrimmed = memory.kept < memory.total;
  showNanoMemoryNote(memory);
  return false;
}

// Tokens the prompt needs, or null when Nano can't measure it (then Nano decides itself).
// Images can't be measured as text, so prompts with images are left to Nano too.
async function measureNanoPrompt(prompt, images) {
  if (activeBackend !== "nano" || images.length || !session) return null;
  if (!nanoMeasureFunction(session)) return null;
  try {
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("TIMEOUT")), 2000));
    return await Promise.race([nanoMeasure(prompt), timeout]);
  } catch (err) {
    logDebug("Could not measure the prompt; Nano will decide if it fits:", err);
    return null;
  }
}

// What a new chat session has free: the window minus the system prompt in the base session.
function nanoEmptySessionRoom() {
  const systemTokens = nanoUsageOf(nanoBaseSession);
  return Math.max(0, nanoWindow() - systemTokens);
}

// Shows each answer's outcome and stores the reply in its chat. The chat continues from the
// first answer that has text (a stopped answer keeps what it wrote); the user can switch to
// another one with the tabs. The question is saved even when no answer came back.
async function recordResponses(group, results, chat) {
  const variants = [];
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === "fulfilled") {
      variants.push(result.value);
    } else {
      const variant = await showResponseError(group.bubbles[i], result.reason);
      if (variant.failed) group.markFailed(i);
      variants.push(variant);
    }
  }

  const isOpenChat = chat.id === currentSessionId;
  const selected = variants.findIndex(v => !v.failed);
  if (selected >= 0) {
    const entry = { role: "assistant", content: variants[selected].content, reasoning: variants[selected].reasoning };
    if (variants.length > 1) {
      entry.variants = variants;
      entry.selected = selected;
    }
    chat.history.push(entry);
    if (isOpenChat) {
      group.setActive(selected);
      bindVariantSelection(group, entry);
      if (activeBackend === "nano") adoptNanoVariant(selected);
    }
  }
  saveConversation(chat.id, chat.history);
}

const STOPPED_TEXT = "(Generation stopped)";

// Renders a failed or stopped answer in its bubble and returns it as a history variant.
// A stopped answer keeps the text streamed so far; one with no text counts as failed.
async function showResponseError(bubble, err) {
  if (err?.name === "AbortError") {
    const partial = streamedText.get(bubble);
    if (partial?.text.trim()) {
      finalizeMessage(bubble, partial.text, partial.reasoning);
      return { content: partial.text, reasoning: partial.reasoning, stopped: true };
    }
    finalizeMessage(bubble, STOPPED_TEXT);
    return { content: STOPPED_TEXT, reasoning: "", failed: true };
  }

  let message;
  if (activeBackend === "nano") {
    logError("Nano prompt error:", err);
    const removed = await recoverIfNanoModelRemoved();
    message = removed
      ? "⚠️ Chrome removed the Gemini Nano model (usually to free disk space).\n\nSend your message again to download it again."
      : describeNanoPromptError(err);
  } else {
    logError("Prompt error:", err);
    message = `⚠️ Error: ${err?.message}`;
  }
  finalizeMessage(bubble, message);
  return { content: message, reasoning: "", failed: true };
}

// Stop moves the panel to "stopping"; sendMessage() returns it to idle once the streams end.
// While generating there is always an abortController (made in sendMessage), so "stopping"
// always means something was really asked to stop.
function stopGeneration() {
  if (panelState !== "generating") return;
  setPanelState("stopping");
  abortController.abort();
}
