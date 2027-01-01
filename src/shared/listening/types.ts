export interface SpeechSegment { text: string; cfi: string }
export interface SpeechChapter { href: string; label: string; segments: SpeechSegment[]; startIndex: number }
