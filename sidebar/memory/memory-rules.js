// What may be saved as a memory, and when two memories say the same thing.
// memory-store.js calls these before every create and update, so the rules hold for both the
// model's memory tool and the Memory panel.
"use strict";

// ===================== SENSITIVE DATA =====================
// Secrets and ID numbers are never kept, whoever asks. Words a person would only use about a
// secret are matched; "pin code" is not, because in India it is the postal code.
const SENSITIVE_WORDS = /\b(passwords?|passcodes?|pin numbers?|atm pin|card pin|cvv|cvc|otp|one[- ]time code|api keys?|secret keys?|private keys?|access tokens?|ssn|social security|aadhaa?r|passport numbers?|account numbers?|routing numbers?|iban)\b/i;

// A US Social Security number written the usual way: 123-45-6789.
const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/;

// Phone numbers have at most 15 digits (E.164). Payment cards have 13 to 19.
const MAX_PHONE_DIGITS = 15;
const MIN_CARD_DIGITS = 13;
const MIN_ALWAYS_SENSITIVE_DIGITS = 16;

function looksSensitive(text) {
  return SENSITIVE_WORDS.test(text) || SSN_PATTERN.test(text) || digitRuns(text).some(isSensitiveDigitRun);
}

// Each run of digits, allowing the spaces and dashes people type inside numbers.
// "+91 98765 43210" stays one run, with its "+".
function digitRuns(text) {
  return String(text).match(/\+?\d(?:[ -]?\d)*/g) || [];
}

// Layered so one miss doesn't let a card through:
// 1. A run starting with "+" is a phone number with a country code: allowed up to 15 digits.
// 2. 16+ digits is too long to be a phone, so it is treated as a card even if its check digit is wrong (a typo).
// 3. 13-15 digits is a card when it passes the Luhn check every payment card uses.
// 4. 12 digits grouped 4-4-4 is how an Aadhaar number is written.
function isSensitiveDigitRun(run) {
  const digits = run.replace(/\D/g, "");
  if (run.startsWith("+")) return digits.length > MAX_PHONE_DIGITS;
  if (digits.length >= MIN_ALWAYS_SENSITIVE_DIGITS) return true;
  if (digits.length >= MIN_CARD_DIGITS) return passesLuhn(digits);
  return /^\d{4}[ -]\d{4}[ -]\d{4}$/.test(run);
}

function passesLuhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

// ===================== DUPLICATES =====================
// Words that say who the fact is about, not what it says, so "The user is a developer." and
// "User is a developer." count as the same fact. Words like "not" and "in" are kept on purpose.
const MEMORY_FILLER_WORDS = new Set(["the", "a", "an", "is", "are", "am", "i", "i'm", "im", "my", "me"]);

// Share of words two facts must have in common to count as the same. 0.8 keeps
// "Is a senior software developer" apart from "Is a software developer" (that is an update).
const DUPLICATE_WORD_OVERLAP = 0.8;

// A description this short ("Sam") only means something with its title ("Name" vs "Dog's name").
const MIN_SELF_CONTAINED_WORDS = 2;

function isSameMemory(a, b) {
  const wordsA = memoryMeaningWords(memoryFactText(a));
  const wordsB = memoryMeaningWords(memoryFactText(b));
  // Nothing but filler words ("I am"): fall back to comparing the text itself.
  if (!wordsA.size || !wordsB.size) return normalizeMemoryText(memoryFactText(a)) === normalizeMemoryText(memoryFactText(b));
  return wordOverlap(wordsA, wordsB) >= DUPLICATE_WORD_OVERLAP;
}

// The description says the fact; the title is added only when the description is too short to stand alone.
function memoryFactText({ title = "", description = "" }) {
  return memoryMeaningWords(description).size >= MIN_SELF_CONTAINED_WORDS ? description : `${title} ${description}`;
}

function normalizeMemoryText(text) {
  return String(text).toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/\s+/g, " ").trim();
}

function memoryMeaningWords(text) {
  return new Set(normalizeMemoryText(text).split(" ").filter(w => w && !MEMORY_FILLER_WORDS.has(w)));
}

// Jaccard overlap: shared words over all words.
function wordOverlap(a, b) {
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}
