import React from 'react';

interface VisualizerProps {
  active: boolean;
}

export const Visualizer: React.FC<VisualizerProps> = ({ active }) => {
  return (
    <div className="flex items-center justify-center space-x-1 h-12">
      {[...Array(5)].map((_, i) => (
        <div
          key={i}
          className={`w-2 bg-blue-500 rounded-full transition-all duration-300 ${
            active ? 'animate-pulse' : 'h-2 opacity-30'
          }`}
          style={{
            height: active ? `${Math.random() * 24 + 12}px` : '8px',
            animationDelay: `${i * 0.1}s`
          }}
        />
      ))}
    </div>
  );
};