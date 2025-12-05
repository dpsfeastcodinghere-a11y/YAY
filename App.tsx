import React, { useRef, useState, useEffect, useCallback } from 'react';
import { GoogleGenAI, LiveServerMessage, Modality } from '@google/genai';
import { LogEntry, DEFAULT_GREETING, MODEL_NAME } from './types';
import { decode, decodeAudioData, createAudioBlob, blobToBase64 } from './utils/audioHelper';
import { Visualizer } from './components/Visualizer';

const App: React.FC = () => {
  // --- Refs for managing non-React state ---
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const inputAudioContextRef = useRef<AudioContext | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const frameIntervalRef = useRef<number | null>(null);
  const sessionPromiseRef = useRef<Promise<any> | null>(null);
  const mountedRef = useRef(true);

  // --- React State ---
  const [isConnected, setIsConnected] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [isTalking, setIsTalking] = useState(false);
  const [customGreeting, setCustomGreeting] = useState(DEFAULT_GREETING);
  const [error, setError] = useState<string | null>(null);

  // Helper to add logs safely
  const addLog = useCallback((message: string, type: LogEntry['type'] = 'info') => {
    setLogs(prev => [...prev.slice(-49), { timestamp: new Date(), message, type }]);
  }, []);

  // Initialize AudioContexts on user interaction or first mount (if allowed)
  const ensureAudioContexts = () => {
    if (!audioContextRef.current) {
      audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
    }
    if (!inputAudioContextRef.current) {
      inputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
    }
  };

  const stopEverything = useCallback(() => {
    if (frameIntervalRef.current) {
      window.clearInterval(frameIntervalRef.current);
      frameIntervalRef.current = null;
    }
    
    // Close session if possible - typically we just drop the reference as the API doesn't expose a clean sync close method easily outside of the callback
    // But for the Live API, disconnecting is often handling by closing the socket which the SDK manages.
    // We will rely on 'isConnected' state to prevent sending more data.
    
    setIsConnected(false);
    setIsTalking(false);
    addLog("Session disconnected", 'info');
  }, [addLog]);

  const startSession = async () => {
    setError(null);
    ensureAudioContexts();
    
    if (!process.env.API_KEY) {
      setError("API_KEY not found in environment.");
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ 
        video: { width: 640, height: 480 },
        audio: true 
      });
      
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }

      const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
      
      addLog("Connecting to Gemini Live...", 'info');
      
      const config = {
        model: MODEL_NAME,
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: `You are a friendly Greeter AI for a student club presentation. 
          Your ONLY job is to visually detect if a person is present in the video feed.
          
          Protocol:
          1. If you see a person, say EXACTLY this phrase: "${customGreeting}".
          2. After saying it, wait for 10 seconds before greeting again to avoid repetition, unless a new person appears.
          3. If the user speaks to you, respond briefly and politely, then remind them to check out the project.
          4. Be enthusiastic and warm.`,
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
        }
      };

      const sessionPromise = ai.live.connect({
        ...config,
        callbacks: {
          onopen: () => {
            addLog("Connected! Starting video & audio stream.", 'info');
            setIsConnected(true);
            
            // --- 1. Audio Input Stream ---
            const inputCtx = inputAudioContextRef.current!;
            const source = inputCtx.createMediaStreamSource(stream);
            // Use ScriptProcessor for raw PCM access (standard for this API currently)
            const scriptProcessor = inputCtx.createScriptProcessor(4096, 1, 1);
            
            scriptProcessor.onaudioprocess = (e) => {
              if (!mountedRef.current || !sessionPromiseRef.current) return;
              
              const inputData = e.inputBuffer.getChannelData(0);
              const pcmBlob = createAudioBlob(inputData);
              
              sessionPromiseRef.current.then(session => {
                session.sendRealtimeInput({ media: pcmBlob });
              });
            };
            
            source.connect(scriptProcessor);
            scriptProcessor.connect(inputCtx.destination);
            
            // --- 2. Video Input Stream ---
            const canvas = canvasRef.current!;
            const video = videoRef.current!;
            const ctx = canvas.getContext('2d');
            
            // Send frames at ~2 FPS to balance latency and bandwidth
            frameIntervalRef.current = window.setInterval(async () => {
              if (!mountedRef.current || !ctx || !video) return;
              
              canvas.width = video.videoWidth;
              canvas.height = video.videoHeight;
              ctx.drawImage(video, 0, 0);
              
              canvas.toBlob(async (blob) => {
                if (blob && sessionPromiseRef.current) {
                   const base64Data = await blobToBase64(blob);
                   sessionPromiseRef.current!.then(session => {
                     session.sendRealtimeInput({
                       media: { data: base64Data, mimeType: 'image/jpeg' }
                     });
                   });
                }
              }, 'image/jpeg', 0.5);
              
            }, 500); 
          },
          onmessage: async (msg: LiveServerMessage) => {
            // Handle Audio Output
            const audioData = msg.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (audioData && audioContextRef.current) {
              setIsTalking(true);
              const ctx = audioContextRef.current;
              nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
              
              const audioBuffer = await decodeAudioData(
                decode(audioData),
                ctx,
                24000,
                1
              );
              
              const source = ctx.createBufferSource();
              source.buffer = audioBuffer;
              source.connect(ctx.destination);
              source.onended = () => setIsTalking(false);
              source.start(nextStartTimeRef.current);
              
              nextStartTimeRef.current += audioBuffer.duration;
            }

            // Handle Text Transcription (optional logging)
            if (msg.serverContent?.modelTurn?.parts?.[0]?.text) {
               addLog(`AI: ${msg.serverContent.modelTurn.parts[0].text}`, 'model');
            }
          },
          onclose: () => {
            addLog("Connection closed", 'info');
            stopEverything();
          },
          onerror: (err) => {
            addLog(`Error: ${err}`, 'error');
            console.error(err);
            stopEverything();
          }
        }
      });

      sessionPromiseRef.current = sessionPromise;

    } catch (err: any) {
      setError(err.message || "Failed to start session");
      stopEverything();
    }
  };

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      stopEverything();
    };
  }, [stopEverything]);

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100 font-sans selection:bg-purple-500 selection:text-white">
      {/* Header */}
      <header className="border-b border-gray-800 bg-gray-900/50 backdrop-blur-md sticky top-0 z-10">
        <div className="max-w-5xl mx-auto px-4 py-4 flex justify-between items-center">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-purple-500 to-blue-600 flex items-center justify-center shadow-lg shadow-purple-500/20">
              <svg className="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19.428 15.428a2 2 0 00-1.022-.547l-2.384-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z" />
              </svg>
            </div>
            <h1 className="text-xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-purple-400 to-blue-400">
              Club Greeter AI
            </h1>
          </div>
          <div className="flex items-center gap-2">
             <div className={`w-2 h-2 rounded-full ${isConnected ? 'bg-green-500 animate-pulse' : 'bg-red-500'}`}></div>
             <span className="text-xs font-mono text-gray-400">{isConnected ? 'LIVE' : 'OFFLINE'}</span>
          </div>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 py-8 grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Left Column: Camera & Controls */}
        <div className="lg:col-span-2 space-y-6">
          
          {/* Video Container */}
          <div className="relative aspect-video bg-gray-900 rounded-2xl overflow-hidden border border-gray-800 shadow-2xl shadow-black/50 ring-1 ring-white/5 group">
            <video 
              ref={videoRef} 
              className="w-full h-full object-cover transform scale-x-[-1]" 
              autoPlay 
              playsInline 
              muted 
            />
            
            {/* Overlay Status */}
            <div className="absolute top-4 left-4 flex gap-2">
               {isTalking && (
                 <div className="px-3 py-1 bg-black/60 backdrop-blur-md rounded-full border border-white/10 flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
                    <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-bounce"></span>
                    <span className="text-xs font-medium text-blue-200">Speaking...</span>
                 </div>
               )}
            </div>
            
            {/* Start Overlay */}
            {!isConnected && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/40 backdrop-blur-[2px] transition-all">
                <button
                  onClick={startSession}
                  className="px-8 py-3 bg-white text-gray-900 rounded-full font-bold hover:bg-gray-100 hover:scale-105 transition-all shadow-[0_0_40px_-10px_rgba(255,255,255,0.3)] flex items-center gap-2"
                >
                  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  Start Greeter
                </button>
              </div>
            )}
            
            {/* Visualizer Overlay */}
            <div className="absolute bottom-0 left-0 right-0 h-16 bg-gradient-to-t from-black/80 to-transparent flex items-end justify-center pb-4">
               <Visualizer active={isTalking} />
            </div>
          </div>
          
          {/* Controls */}
          <div className="bg-gray-900/50 rounded-xl p-6 border border-gray-800">
             <h3 className="text-sm font-semibold text-gray-400 mb-4 uppercase tracking-wider">Configuration</h3>
             <div className="space-y-4">
                <div>
                   <label className="block text-sm text-gray-300 mb-2">Greeting Phrase</label>
                   <div className="flex gap-2">
                     <input 
                       type="text" 
                       value={customGreeting}
                       onChange={(e) => setCustomGreeting(e.target.value)}
                       disabled={isConnected}
                       className="flex-1 bg-gray-800 border border-gray-700 rounded-lg px-4 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent outline-none disabled:opacity-50 transition-all"
                     />
                     {isConnected && (
                       <button 
                         onClick={stopEverything}
                         className="px-4 py-2 bg-red-500/10 text-red-400 border border-red-500/20 rounded-lg hover:bg-red-500/20 text-sm font-medium transition-colors"
                       >
                         Stop
                       </button>
                     )}
                   </div>
                   <p className="text-xs text-gray-500 mt-2">
                     Changing the greeting requires restarting the session. The AI uses this phrase to welcome detected guests.
                   </p>
                </div>
             </div>
          </div>
          
          {/* Hidden Canvas for Processing */}
          <canvas ref={canvasRef} className="hidden" />
        </div>

        {/* Right Column: Logs */}
        <div className="lg:col-span-1 h-[600px] flex flex-col">
          <div className="bg-gray-900/50 border border-gray-800 rounded-xl flex flex-col h-full overflow-hidden shadow-xl">
             <div className="p-4 border-b border-gray-800 bg-gray-800/30 flex justify-between items-center">
               <h3 className="font-semibold text-gray-200">Live Activity</h3>
               <span className="text-xs text-gray-500 px-2 py-1 bg-gray-800 rounded">{logs.length} events</span>
             </div>
             <div className="flex-1 overflow-y-auto p-4 space-y-3 font-mono text-sm relative">
                {logs.length === 0 && (
                   <div className="absolute inset-0 flex items-center justify-center text-gray-600 italic">
                      Waiting for events...
                   </div>
                )}
                {logs.map((log, i) => (
                   <div key={i} className={`flex gap-3 animate-in fade-in slide-in-from-left-2 duration-300`}>
                      <span className="text-gray-600 text-xs mt-1 shrink-0">
                        {log.timestamp.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute:'2-digit', second:'2-digit' })}
                      </span>
                      <div className={`flex-1 break-words ${
                        log.type === 'error' ? 'text-red-400' : 
                        log.type === 'model' ? 'text-purple-300' :
                        log.type === 'user' ? 'text-blue-300' : 'text-gray-400'
                      }`}>
                         {log.type === 'model' && <span className="text-xs font-bold uppercase text-purple-500 mr-2">AI</span>}
                         {log.message}
                      </div>
                   </div>
                ))}
             </div>
          </div>
          
          {error && (
            <div className="mt-4 p-4 bg-red-900/20 border border-red-500/30 rounded-xl text-red-200 text-sm flex items-start gap-3">
              <svg className="w-5 h-5 shrink-0 text-red-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
              </svg>
              {error}
            </div>
          )}
        </div>
      </main>
    </div>
  );
};

export default App;