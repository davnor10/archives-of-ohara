import { useEffect, useRef } from 'react'

// One step of the value per this much rotation, so the spokes click round like detents
const NOTCH_DEG = 15

const ANGLES = [0, 45, 90, 135, 180, 225, 270, 315]

export function WheelArt(): React.JSX.Element {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true">
      {ANGLES.map((a) => (
        <g key={a} transform={`rotate(${a} 50 50)`}>
          {/* handle */}
          <rect x="46" y="1" width="8" height="15" rx="4" fill="#6b3f1d" stroke="#2a1508" strokeWidth="1" />
          <rect x="48" y="3" width="2" height="10" rx="1" fill="#b98148" />
          {/* spoke */}
          <path d="M47 42 L45.5 20 H54.5 L53 42 Z" fill="#9a6a35" stroke="#2a1508" strokeWidth="1" />
          <circle cx="50" cy="28" r="2.4" fill="#e0c068" stroke="#2a1508" strokeWidth="0.6" />
        </g>
      ))}
      {/* rim */}
      <circle cx="50" cy="50" r="33" fill="none" stroke="#2a1508" strokeWidth="11" />
      <circle cx="50" cy="50" r="33" fill="none" stroke="#7d4b22" strokeWidth="9" />
      <circle cx="50" cy="50" r="35.5" fill="none" stroke="#b98148" strokeWidth="1" />
      <circle cx="50" cy="50" r="33" fill="none" stroke="#e0c068" strokeWidth="1" strokeDasharray="1.5 6.5" />
      {/* hub */}
      <circle cx="50" cy="50" r="12" fill="#c9a84c" stroke="#2a1508" strokeWidth="1.5" />
      <circle cx="50" cy="50" r="7.5" fill="#7d4b22" stroke="#e0c068" strokeWidth="1" />
      <circle cx="50" cy="50" r="2.5" fill="#e0c068" />
    </svg>
  )
}

interface Props {
  label: string
  value: number
  step: number
  max: number
  onChange: (value: number) => void
}

export default function ShipWheel({ label, value, step, max, onChange }: Props): React.JSX.Element {
  const drag = useRef<{ angle: number; rest: number } | null>(null)
  const valueRef = useRef(value) // pointer events can outrun re-renders
  useEffect(() => { valueRef.current = value }, [value])

  const nudge = (notches: number): void => {
    const next = Math.max(-max, Math.min(max, Math.round((valueRef.current + notches * step) * 100) / 100))
    valueRef.current = next
    onChange(next)
  }

  const pointerAngle = (e: React.PointerEvent<HTMLDivElement>): number => {
    const r = e.currentTarget.getBoundingClientRect()
    return (Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)) * 180) / Math.PI
  }

  const text = `${value > 0 ? '+' : ''}${value.toFixed(2)}s`

  return (
    <div>
      <div className="ship-wheel-row">
        <button className="ship-wheel-turn" onClick={() => nudge(-1)} title={`Earlier by ${step}s`}>◂ Earlier</button>
        <div
          className="ship-wheel"
          role="slider"
          tabIndex={0}
          aria-label={label}
          aria-valuemin={-max}
          aria-valuemax={max}
          aria-valuenow={value}
          aria-valuetext={text}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            drag.current = { angle: pointerAngle(e), rest: 0 }
          }}
          onPointerMove={(e) => {
            if (!drag.current) return
            const angle = pointerAngle(e)
            // Shortest way round, so crossing the ±180° seam isn't read as a full turn
            const delta = ((angle - drag.current.angle + 540) % 360) - 180
            const total = drag.current.rest + delta
            const notches = Math.trunc(total / NOTCH_DEG)
            drag.current = { angle, rest: total - notches * NOTCH_DEG }
            if (notches !== 0) nudge(notches)
          }}
          onPointerUp={() => { drag.current = null }}
          onPointerCancel={() => { drag.current = null }}
          onWheel={(e) => nudge(e.deltaY > 0 ? 1 : -1)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nudge(-1)
            else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nudge(1)
            else if (e.key === 'Home') onChange(0)
            else return
            e.preventDefault()
            e.stopPropagation() // the player binds the arrows to skip
          }}
        >
          <div className="ship-wheel-art" style={{ transform: `rotate(${(value / step) * NOTCH_DEG}deg)` }}>
            <WheelArt />
          </div>
        </div>
        <button className="ship-wheel-turn" onClick={() => nudge(1)} title={`Later by ${step}s`}>Later ▸</button>
      </div>
      <button
        className={`ship-wheel-value ${value !== 0 ? 'shifted' : ''}`}
        onClick={() => onChange(0)}
        title="Click to reset"
        aria-label={`${label} ${text}, reset`}
      >
        {text}
      </button>
    </div>
  )
}
