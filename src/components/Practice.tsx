import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from './ui/Button';
import { Card } from './ui/Card';
import { useKolam } from './KolamContext';
import { loopPaths } from '../utils/kolamLogic';
import { guideDotColour, ringPath, ringStyle } from '../utils/radial';
import { kolamDotColour } from '../lib/artwork';
import { KOLAM_UNIT, currentGroup, dotPlace, expectedDots, finishGroup, focusMessage, geometricPlan, isFinished, keyboardStep, kolamPlan, mehendiPlan, radialPlan, startPractice, tapDot, tracedPlan, type PracticePlan, type PracticeState } from '../utils/practice';
import { layerTransform, tracedBackground } from '../utils/traced';
import { shapePath } from '../utils/geometric';
import { handSvg, mehendiSurround, strokePath } from '../utils/mehendi';

const HINT = '#C62839';
const SINGULAR: Record<string, string> = { dots: 'dot', strokes: 'stroke', petals: 'petal', leaves: 'leaf', curls: 'curl', circle: 'circle', 'centre circle': 'circle', bends: 'bend', shapes: 'shape' };

const instructions = (plan: PracticePlan, group: number) => {
    const shape = plan.shapes[group];
    if (plan.kind === 'mehendi') return shape === 'dots' ? 'Tap each dot to put down a drop of paste.' : `Tap the point where a ${shape === 'petals' ? 'petal' : 'line'} starts, then each point along it in order. A closed shape comes back to where it began, and either way round is fine.`;
    if (plan.kind === 'traced') return 'Tap the dot where the ringed line starts, then each dot along the outline in order, back to the start. The line follows the real curve between dots. Either way round is fine.';
    if (plan.kind === 'geometric') return `Now draw ${plan.groups[group]}. Lines run straight from dot to dot: tap a ringed corner to start, then every dot the line passes through, back to the corner.`;
    if (plan.kind === 'kolam') return 'The line never touches a dot: it bends round one dot, then the next. Start at the ringed dot and tap each dot in the order the line goes round it.';
    if (shape === 'curls') return 'Tap each dot to wind a curl round it: start at the pointed tip and curl in round the dot. Go round the ring one dot after another.';
    if (shape === 'centre circle') return 'Tap the centre dot to draw a circle round it.';
    if (shape === 'circle') return 'Tap the dots round the centre one after another to draw the circle through them.';
    return `Tap the dot where a ${SINGULAR[shape] ?? 'shape'} starts, then the dots along its edge in order, and back to the start. Either way round is fine.`;
};

/** Draw the design in the studio yourself, by tapping its dots in the order the line goes. */
const Practice: React.FC = () => {
    const k = useKolam();
    const plan = useMemo(
        () => (k.mode === 'kolam' ? kolamPlan(k.design) : k.mode === 'radial' ? radialPlan(k.radial) : k.mode === 'geometric' ? geometricPlan(k.geometric) : k.mode === 'mehendi' ? mehendiPlan(k.mehendi) : k.mode === 'traced' && k.traced ? tracedPlan(k.traced) : null),
        [k.mode, k.design, k.radial, k.geometric, k.mehendi, k.traced],
    );
    const [state, setState] = useState(() => (plan ? startPractice(plan) : null));
    const [misses, setMisses] = useState(0);
    const [hint, setHint] = useState(false);
    const [ghost, setGhost] = useState(true);
    const [message, setMessage] = useState('');
    const [flash, setFlash] = useState<{ dot: number; ok: boolean; at: number } | null>(null);
    const svg = useRef<SVGSVGElement>(null);
    // The valid dot the keyboard has chosen (an index into expectedDots), and whether the drawing has focus.
    const [cursor, setCursor] = useState(0);
    const [focused, setFocused] = useState(false);
    const pointerFocus = useRef(false);

    const restart = () => {
        if (plan) setState(startPractice(plan));
        setMisses(0);
        setHint(false);
        setMessage('');
        setCursor(0);
    };
    useEffect(restart, [plan]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!flash) return;
        const timer = setTimeout(() => setFlash(null), 450);
        return () => clearTimeout(timer);
    }, [flash]);

    if (!plan || !state) {
        return <Card><p className="text-ink">Practice works with the designs from the studio and with designs read from your photos. Choose one above, then come back here.</p></Card>;
    }

    const background = plan.kind === 'mehendi' ? mehendiSurround(k.mehendi.skin)
        : plan.kind === 'traced' && k.traced ? tracedBackground(k.traced)
        : plan.kind === 'kolam' ? k.kolamColours.background : plan.kind === 'geometric' ? k.geometric.background : k.radial.background;
    const line = plan.kind === 'mehendi' ? k.mehendi.ink : plan.kind === 'kolam' ? k.kolamColours.colors[0] : plan.kind === 'geometric' ? k.geometric.line : guideDotColour(background);
    const dotColour = plan.kind === 'radial' || plan.kind === 'traced' || plan.kind === 'mehendi' ? line : kolamDotColour(background);
    const finished = isFinished(state);
    const group = currentGroup(plan, state);
    const expected = finished ? [] : expectedDots(plan, state);
    const showHint = hint || misses >= 2;
    // Henna has many waypoints, so only those of the stage being drawn are shown.
    const shown = plan.kind === 'mehendi' && !finished ? new Set(plan.strokes.filter(s => s.group === group).flatMap(s => s.dots)) : null;
    const [vx, vy, vw, vh] = plan.viewBox.split(' ').map(Number);
    const strokesDone = state.done.filter(Boolean).length;
    const inGroup = plan.strokes.filter(s => s.group === group);
    const groupDone = inGroup.filter(s => state.done[plan.strokes.indexOf(s)]).length;

    const ghostPaths = plan.kind === 'mehendi'
        ? k.mehendi.strokes.map(strokePath)
        : plan.kind === 'traced'
        ? plan.strokes.map(st => st.pieces.join(''))
        : plan.kind === 'kolam'
        ? loopPaths(k.design, KOLAM_UNIT, 1)
        : plan.kind === 'geometric'
        ? k.geometric.shapes.map(shape => shapePath(k.geometric, shape, KOLAM_UNIT))
        : k.radial.rings.filter(r => r.motif !== 'dot').map(ringPath);

    const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
        pointerFocus.current = true;
        setFocused(false);
        if (finished || !svg.current) return;
        const matrix = svg.current.getScreenCTM();
        if (!matrix) return;
        const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
        // A fingertip is about 24 pixels across: a tap that close to a right dot counts.
        const reach = (24 * vw) / svg.current.getBoundingClientRect().width;
        const near = (candidates: number[]) => {
            let best = -1;
            let bestDistance = Infinity;
            for (const i of candidates) {
                const distance = Math.hypot(plan.dots[i].x - p.x, plan.dots[i].y - p.y);
                if (distance < bestDistance) { best = i; bestDistance = distance; }
            }
            return bestDistance <= Math.max(reach, plan.dotRadius * 3) ? best : -1;
        };
        let best = near(expected);
        if (best < 0) best = near(plan.dots.map((_, i) => i).filter(i => !shown || shown.has(i)));
        // Ignore taps far from any dot.
        if (best < 0) return;
        commit(best);
    };

    /** A tap on a dot, by finger or by key: draws the line when the dot is right, and says what happened. */
    const commit = (dot: number, viaKeyboard = false, outcome?: ReturnType<typeof tapDot>) => {
        const result = outcome ?? tapDot(plan, state, dot);
        const p = plan;
        const st = state;
        setFlash({ dot, ok: result.ok, at: Date.now() });
        // With the keyboard, each message ends by saying where to go next.
        const next = (after: PracticeState) => (viaKeyboard ? ` ${focusMessage(p, after, 0)}` : '');
        if (result.ok) {
            setState(result.state);
            setMisses(0);
            setHint(false);
            setCursor(0);
            if (isFinished(result.state)) setMessage(k.mode === 'radial' && k.radial.dotsInColour ? 'Well done! Every dot is inside its curl, and the design is finished.' : 'Well done! You have drawn the whole design. Now it is ready for colour.');
            else if (currentGroup(p, result.state) !== group) setMessage(`Well done, that finishes ${p.groups[group]}. On to the next.${next(result.state)}`);
            else setMessage(`${result.finishedStroke ? 'Good. Next one.' : viaKeyboard ? 'Good.' : ''}${next(result.state)}`.trim());
        } else {
            setMisses(m => m + 1);
            setMessage(st.active
                ? 'Not that dot. The line goes on to a dot close to the last one; the red ring shows where.'
                : p.showStart ? 'Start at a ringed dot.' : `Start a ${SINGULAR[p.shapes[group]] ?? 'shape'} of ${p.groups[group]}: the red rings show where you can begin.`);
        }
    };

    const onKeyDown = (e: React.KeyboardEvent<SVGSVGElement>) => {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        const out = keyboardStep(plan, state, cursor, e.key, e.shiftKey);
        if (!out.handled) return;
        e.preventDefault();
        pointerFocus.current = false;
        setFocused(true);
        if (out.tap) { commit(out.tap.dot, true, out.tap.result); return; }
        setCursor(out.cursor);
        setMessage(focusMessage(plan, state, out.cursor));
    };

    // Only keyboard focus shows the ring and the key instructions; a mouse or touch tap focuses the drawing too,
    // and must not hand out a free hint.
    const onFocus = (e: React.FocusEvent<SVGSVGElement>) => {
        if (pointerFocus.current) return;
        let keyboard = true;
        try { keyboard = e.currentTarget.matches(':focus-visible'); } catch { /* selector unsupported: treat as keyboard */ }
        if (!keyboard) return;
        setFocused(true);
        setMessage(m => (m ? m : focusMessage(plan, state, cursor)));
    };

    const colourFinal = finished && (
        plan.kind === 'mehendi'
            ? k.mehendi.strokes.map((s, i) => <path key={i} d={strokePath(s)} fill={s.filled ? k.mehendi.ink : 'none'} stroke={s.kind === 'dot' ? 'none' : k.mehendi.ink} strokeWidth={plan.lineWidth} strokeLinecap="round" strokeLinejoin="round" className="fade-in" />)
            : plan.kind === 'traced' && k.traced
            ? <g transform={layerTransform(k.traced)}>{k.traced.layers.map((l, i) => <path key={i} d={l.path} fill={l.color} fillRule="evenodd" className="fade-in" />)}</g>
            : plan.kind === 'geometric'
            ? k.geometric.shapes.map((shape, i) => <path key={i} d={shapePath(k.geometric, shape, KOLAM_UNIT)} fill={shape.fill ?? 'none'} stroke={line} strokeWidth={plan.lineWidth} strokeLinejoin="round" className="fade-in" />)
            : plan.kind === 'kolam'
            ? loopPaths(k.design, KOLAM_UNIT, 1).map((d, i) => <path key={i} d={d} fill="none" stroke={k.kolamColours.colors[i % k.kolamColours.colors.length]} strokeWidth={plan.lineWidth} strokeLinecap="round" />)
            : k.radial.dotsInColour
                // The dots were coloured from the start: the drawing is already finished.
                ? <g fill="none" stroke={line} strokeWidth={plan.lineWidth} strokeLinecap="round" strokeLinejoin="round">{state.drawn.map((d, i) => <path key={i} d={d} />)}</g>
                : [...k.radial.rings].map((r, i) => { const s = ringStyle(k.radial, r); return <path key={i} d={ringPath(r)} fill={s.fill} stroke={s.stroke} strokeWidth={s.strokeWidth} strokeLinejoin="round" className="fade-in" />; })
    );

    return (
        <div className="grid md:grid-cols-2 gap-6 md:gap-10 items-start">
            <div className="space-y-4">
                <div className="kolam-border rounded-2xl p-3 bg-white/60">
                    <svg
                        ref={svg}
                        viewBox={plan.viewBox}
                        className="w-full aspect-square touch-manipulation cursor-pointer select-none rounded-lg focus:outline-none focus-visible:ring-4 focus-visible:ring-kaavi focus-visible:ring-offset-2"
                        onPointerDown={onPointerDown}
                        onKeyDown={onKeyDown}
                        onFocus={onFocus}
                        onBlur={() => { setFocused(false); pointerFocus.current = false; }}
                        tabIndex={0}
                        role="application"
                        aria-label={`Practice drawing: ${finished ? 'finished' : `${plan.groups[group]}, ${groupDone} of ${inGroup.length} ${inGroup.length === 1 ? SINGULAR[plan.shapes[group]] ?? 'shape' : plan.shapes[group]} drawn`}. Use the arrow keys to choose a dot and Enter or Space to tap it.`}
                        aria-describedby="practice-keys"
                    >
                        <rect x={vx} y={vy} width={vw} height={vh} fill={background} />
                        {plan.kind === 'mehendi' && <g dangerouslySetInnerHTML={{ __html: handSvg(k.mehendi.skin, k.mehendi.side) }} />}
                        {ghost && !finished && <g fill="none" stroke={line} strokeOpacity={0.16} strokeWidth={plan.lineWidth}>{ghostPaths.map((d, i) => <path key={i} d={d} />)}</g>}
                        {colourFinal || (
                            <g fill="none" stroke={line} strokeWidth={plan.lineWidth} strokeLinecap="round" strokeLinejoin="round">
                                {state.drawn.map((d, i) => <path key={i} d={d} />)}
                            </g>
                        )}
                        <g fill={dotColour}>{plan.dots.map((d, i) => (shown && !shown.has(i) ? null : <circle key={i} cx={d.x} cy={d.y} r={plan.dotSizes[i] ?? plan.dotRadius} fill={plan.dotColours[i]} />))}</g>
                        {!finished && (plan.showStart && !state.active || showHint) && expected.map(i => (
                            <circle key={`h${i}`} cx={plan.dots[i].x} cy={plan.dots[i].y} r={plan.dotRadius * 2.6} fill="none" stroke={HINT} strokeWidth={plan.dotRadius * 0.7} className={showHint ? 'animate-pulse' : undefined} />
                        ))}
                        {focused && !finished && expected[Math.min(cursor, expected.length - 1)] !== undefined && (() => {
                            // The dot the keyboard has chosen: a white ring under a dark one, so it shows on any ground.
                            const d = plan.dots[expected[Math.min(cursor, expected.length - 1)]];
                            return (
                                <g fill="none" data-testid="keyboard-focus">
                                    <circle cx={d.x} cy={d.y} r={plan.dotRadius * 4.2} stroke="#fff" strokeWidth={plan.dotRadius * 1.8} />
                                    <circle cx={d.x} cy={d.y} r={plan.dotRadius * 4.2} stroke="#1B1B1B" strokeWidth={plan.dotRadius * 0.8} strokeDasharray={`${plan.dotRadius * 1.6} ${plan.dotRadius * 1.2}`} />
                                </g>
                            );
                        })()}
                        {flash && (
                            <circle key={flash.at} cx={plan.dots[flash.dot].x} cy={plan.dots[flash.dot].y} r={plan.dotRadius * 3.2} fill="none" stroke={flash.ok ? '#2E7D32' : HINT} strokeWidth={plan.dotRadius * 0.6} className="fade-in" />
                        )}
                    </svg>
                </div>
                <p className="text-sm min-h-[1.25rem] text-center text-ink" aria-live="polite">{message}</p>
                <p id="practice-keys" className="text-xs text-center text-muted">With a keyboard: Tab to the drawing, arrow keys to choose a dot, Enter or Space to tap it. The buttons below do it for you.</p>
                <div className="flex flex-wrap justify-center gap-3">
                    {!finished && <Button variant="secondary" size="sm" onClick={() => { setHint(true); setMessage(`The red ring marks ${state.active ? 'the next dot' : 'where to start'}, at the ${dotPlace(plan, expected[0])}.`); }}>Show me where</Button>}
                    {!finished && <Button variant="secondary" size="sm" onClick={() => { setState(finishGroup(plan, state)); setMessage(`${plan.groups[group][0].toUpperCase()}${plan.groups[group].slice(1)} drawn for you.`); }}>Finish this {plan.kind === 'mehendi' ? 'stage' : plan.kind === 'kolam' ? 'line' : plan.kind === 'geometric' ? 'part' : plan.kind === 'traced' ? 'colour' : 'ring'} for me</Button>}
                    <Button size="sm" onClick={restart}>Start again</Button>
                </div>
                <label className="flex min-h-10 items-center justify-center gap-2 text-sm text-ink">
                    <input type="checkbox" checked={ghost} onChange={e => setGhost(e.target.checked)} className="accent-kaavi w-4 h-4" />
                    Show the design faintly underneath
                </label>
            </div>
            {/* On a phone the instructions come first, so the dots and the buttons stay together. */}
            <div className="order-first md:order-none">
                <Card className="space-y-3">
                    <p className="text-xs uppercase tracking-widest text-muted">
                        {finished ? 'Finished' : plan.kind === 'mehendi' ? `Stage ${group + 1} of ${plan.groups.length}: ${plan.groups[group]}` : plan.kind === 'geometric' ? `Part ${group + 1} of ${plan.groups.length}` : plan.kind === 'traced' ? `Colour ${group + 1} of ${plan.groups.length}` : `Drawing ${plan.groups[group]} of ${plan.groups.length}`}
                    </p>
                    <h3 className="font-heading text-2xl text-kaavi">{finished ? 'You drew it!' : 'Draw it yourself'}</h3>
                    <p className="text-ink leading-relaxed">{finished ? 'Every line is in place, in the order it is drawn by hand. Try it on paper or on the floor next, or pick another design in the studio.' : instructions(plan, group)}</p>
                    <div>
                        <div className="h-2 rounded-full bg-kaavi/15 overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={plan.strokes.length} aria-valuenow={strokesDone}>
                            <div className="h-full bg-kaavi transition-all" style={{ width: `${(100 * strokesDone) / plan.strokes.length}%` }} />
                        </div>
                        {!finished && <p className="mt-1 text-sm text-muted">{plan.kind === 'mehendi' ? `${groupDone} of ${inGroup.length} drawn in ${plan.groups[group]}` : `${groupDone} of ${inGroup.length} ${inGroup.length === 1 ? SINGULAR[plan.shapes[group]] ?? 'shape' : plan.shapes[group]} in ${plan.groups[group]}`}</p>}
                    </div>
                </Card>
            </div>
        </div>
    );
};

export default Practice;
