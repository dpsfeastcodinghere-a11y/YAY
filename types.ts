export interface LogEntry {
  timestamp: Date;
  message: string;
  type: 'info' | 'error' | 'user' | 'model';
}

export interface AudioVisualizerProps {
  isPlaying: boolean;
}

export const DEFAULT_GREETING = "Hi, welcome to club presentation. Hope you like our project";
export const MODEL_NAME = 'gemini-2.5-flash-native-audio-preview-09-2025';
