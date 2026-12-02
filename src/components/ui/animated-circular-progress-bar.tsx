import { cn } from "@/lib/utils"

interface AnimatedCircularProgressBarProps {
  max?: number
  min?: number
  value?: number
  gaugePrimaryColor: string
  gaugeSecondaryColor: string
  className?: string
  showValue?: boolean
  strokeWidth?: number
}

export function AnimatedCircularProgressBar({
  max = 100,
  min = 0,
  value = 0,
  gaugePrimaryColor,
  gaugeSecondaryColor,
  className,
  showValue = true,
  strokeWidth = 10,
}: AnimatedCircularProgressBarProps) {
  const currentPercent = max > min ? Math.min(100, Math.max(0, (value - min) / (max - min) * 100)) : 0
  const roundedPercent = Math.round(currentPercent)

  return (
    <div className={cn("relative size-40 text-2xl font-bold", className)}>
      <svg aria-hidden="true" fill="none" className="size-full" strokeWidth={strokeWidth} viewBox="0 0 100 100">
        <circle cx="50" cy="50" r="45" stroke={gaugeSecondaryColor} />
        <circle
          cx="50"
          cy="50"
          r="45"
          pathLength="100"
          stroke={gaugePrimaryColor}
          strokeOpacity={currentPercent === 0 ? 0 : 1}
          strokeDasharray={`${currentPercent} 100`}
          strokeLinecap="butt"
          transform="rotate(-90 50 50)"
          className="motion-safe:transition-[stroke-dasharray] motion-safe:duration-300"
        />
      </svg>
      {showValue && (
        <span data-current-value={roundedPercent} className="absolute inset-0 m-auto size-fit">
          {roundedPercent}
        </span>
      )}
    </div>
  )
}
