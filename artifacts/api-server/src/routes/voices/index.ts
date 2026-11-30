import { Router } from "express";

const router = Router();

// Hamdan (UAE Arabic Male) is first = default for Arabic
const VOICES = [
  { id: "ar-AE-HamdanNeural",  name: "Hamdan (UAE Arabic Male)",      language: "Arabic",  gender: "Male",   locale: "ar-AE" },
  { id: "ar-EG-ShakirNeural",  name: "Shakir (Egyptian Arabic Male)",  language: "Arabic",  gender: "Male",   locale: "ar-EG" },
  { id: "ar-EG-SalmaNeural",   name: "Salma (Egyptian Arabic Female)", language: "Arabic",  gender: "Female", locale: "ar-EG" },
  { id: "ar-SA-HamedNeural",   name: "Hamed (Arabic MSA Male)",        language: "Arabic",  gender: "Male",   locale: "ar-SA" },
  { id: "ar-SA-ZariyahNeural", name: "Zariyah (Arabic MSA Female)",    language: "Arabic",  gender: "Female", locale: "ar-SA" },
  { id: "ar-KW-FahedNeural",   name: "Fahed (Kuwaiti Arabic Male)",    language: "Arabic",  gender: "Male",   locale: "ar-KW" },
  { id: "ar-MA-JamalNeural",   name: "Jamal (Moroccan Arabic Male)",   language: "Arabic",  gender: "Male",   locale: "ar-MA" },
  { id: "ar-IQ-BasselNeural",  name: "Bassel (Iraqi Arabic Male)",     language: "Arabic",  gender: "Male",   locale: "ar-IQ" },
  { id: "en-US-GuyNeural",        name: "Guy (US English Male)",         language: "English", gender: "Male",   locale: "en-US" },
  { id: "en-US-ChristopherNeural",name: "Christopher (US English Male)", language: "English", gender: "Male",   locale: "en-US" },
  { id: "en-US-AriaNeural",       name: "Aria (US English Female)",      language: "English", gender: "Female", locale: "en-US" },
  { id: "en-GB-RyanNeural",       name: "Ryan (UK English Male)",        language: "English", gender: "Male",   locale: "en-GB" },
  { id: "en-US-AndrewMultilingualNeural",      name: "AndrewMultiLang",     language: "English", gender: "Male", locale: "en-US" },
];

router.get("/", (_req, res) => {
  res.json(VOICES);
});

export default router;
