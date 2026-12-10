import React, { useEffect, useRef, useState } from 'react';
import { Button } from './ui/Button';
import { Card } from './ui/Card';
import { Label } from './ui/Label';
import DesignPrinciples from './DesignPrinciples';
import { useKolam } from './KolamContext';
import { ANALYSIS_PRESETS, type AnalysisPreset, type AnalysisResponse, type PhotoQuality, type Point, type Resemblance } from '../types/kolam';
import type { TracedArt } from '../utils/traced';
import { ACCEPTED_TYPES, AnalysisError, MAX_UPLOAD_MB, analysisErrorMessage, analyzeKolam, isRetryable, shrinkImage, type AnalysisErrorKind } from '../lib/api';
import { downloadBlob, parseKolamFile, svgToPng, downloadKolamFile } from '../lib/kolamFile';
import { countLoops, designPath, designToSvg, diamondDesign, makeSingleLine, rowPattern, snapToLattice } from '../utils/kolamLogic';
import { tracedDots, tracedSize } from '../utils/traced';
import { SectionHeading } from './ui/SectionHeading';
import { BRAND } from '../lib/brand';
import { navigate } from '../lib/router';
import { presetSvg } from '../data/designs';
import { readingGuide } from '../data/reading';
import { readerPath, traditionBySlug, withArticle, type Tradition } from '../data/traditions';
import { handOverPhoto, takeHandedOverPhoto } from '../lib/handoff';
import { useI18n } from '../lib/i18n';
import { useCulture } from './culture/CultureContext';
import { GENERAL_VOICE, artName, voiceFor } from '../data/voice';

const ZOOM_LEVELS = [1, 1.5, 2];
const HIT_RADIUS_PX = 12;

const PRESET_LABELS: Record<AnalysisPreset, string> = {
    'balanced': 'Any photo',
    'clean-scan': 'Drawing on paper / scan',
    'phone-photo': 'Phone photo of a floor',
    'noisy-background': 'Textured or busy floor',
};

interface Drag {
    index: number;
    before: Point[];
    start: Point;
    moved: boolean;
}

type Meta = Pick<AnalysisResponse, 'confidence' | 'symmetry' | 'radial' | 'palette'>;

const clamp = (v: number) => Math.min(1, Math.max(0, v));
/**
 * Reads a design from a photo. On an art form's own reader (/alpana/read-a-photo) the sample is that
 * art form's design, and the result opens in that art form's studio; the page shows the heading.
 */
const KolamAnalyzer: React.FC<{ tradition?: Tradition }> = ({ tradition }) => {
    const k = useKolam();
    const { t, lang } = useI18n();
    const kit = useCulture();
    const voice = voiceFor(kit.slug);
    // Designs can be saved only where the dot-design engine makes them (kolam, muggulu, and the general reader).
    const canSave = !tradition || tradition.modes.includes('kolam');
    const savedName = voice === GENERAL_VOICE ? 'kolam' : artName(voice);
    // The result opens in the art form's own studio, kept as read (?from=photo), or in the full studio.
    const openStudio = (part: 'generator' | 'walkthrough') =>
        navigate(tradition ? `/${tradition.slug}?from=photo#${part}` : `/studio#${part}`);
    // Only dot-grid art forms (kolam, muggulu) are read as a grid; the rest are traced.
    const grid = !tradition || tradition.modes.includes('kolam');
    const subject = tradition ? withArticle(tradition.name) : 'a kolam, rangoli or alpana';
    const { dots, setDots, scan, setScan, traced, setTraced, saved, save, remove, open, currentFile } = k;

    const [file, setFile] = useState<File | null>(null);
    const [imageUrl, setImageUrl] = useState<string | null>(null);
    const [meta, setMeta] = useState<Meta | null>(null);
    // The photo as sent, the repaired copy the server read (when it repaired it), and what was done.
    const [originalUrl, setOriginalUrl] = useState<string | null>(null);
    const [repairedUrl, setRepairedUrl] = useState<string | null>(null);
    const [showOriginal, setShowOriginal] = useState(false);
    const [quality, setQuality] = useState<PhotoQuality | null>(null);
    const [resemblance, setResemblance] = useState<Resemblance | null>(null);
    // A free-hand design is traced exactly as drawn, or tidied (wobbles smoothed, petals matched).
    const [tracedSets, setTracedSets] = useState<{ exact: TracedArt; tidied: TracedArt | null } | null>(null);
    const [variant, setVariant] = useState<'exact' | 'tidied'>('exact');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [status, setStatus] = useState(`Take or upload a photo of ${subject}, or try the sample.`);
    const [history, setHistory] = useState<Point[][]>([]);
    const [future, setFuture] = useState<Point[][]>([]);
    const [edited, setEdited] = useState(false);
    const [zoomIndex, setZoomIndex] = useState(0);
    const [preset, setPreset] = useState<AnalysisPreset>(tradition ? readingGuide(tradition).preset : 'balanced');
    const [deskew, setDeskew] = useState(true);
    const [showRecreation, setShowRecreation] = useState(true);
    // How solid the traced copy is drawn over the photo, so the two can be compared.
    const [overlay, setOverlay] = useState(0.85);
    const [surface, setSurface] = useState({ w: 0, h: 0 });
    const [replay, setReplay] = useState(0);

    const canvasRef = useRef<HTMLCanvasElement>(null);
    const surfaceRef = useRef<HTMLDivElement>(null);
    const imageRef = useRef<HTMLImageElement>(null);
    const jsonInputRef = useRef<HTMLInputElement>(null);
    const cameraInputRef = useRef<HTMLInputElement>(null);
    const dragRef = useRef<Drag | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const objectUrlRef = useRef<string | null>(null);
    // What to send again when the visitor presses "Try again" after a failed reading.
    // Set only when a reading failed in a way that sending the same photo again could fix.
    const lastTry = useRef<{ file: File; dots?: Point[]; kind: AnalysisErrorKind } | null>(null);

    const hasSurface = !!imageUrl || dots.length > 0;
    const zoom = ZOOM_LEVELS[zoomIndex];

    useEffect(() => () => {
        if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
        abortRef.current?.abort();
    }, []);

    // Keep the canvas the same size as the displayed image (or blank board).
    useEffect(() => {
        const node = surfaceRef.current;
        if (!node) return;
        const observer = new ResizeObserver(() => setSurface({ w: node.clientWidth, h: node.clientHeight }));
        observer.observe(node);
        return () => observer.disconnect();
    }, [hasSurface]);

    /** The recreated lines and colours, for the exported PNG (on screen they are animated in SVG). */
    const paintRecreation = (ctx: CanvasRenderingContext2D, w: number, h: number) => {
        if (scan?.lattice) {
            const { origin: o, u, v } = scan.lattice;
            const strands = new Path2D(designPath(scan.design));
            ctx.save();
            ctx.transform(w * u.x, h * u.y, w * v.x, h * v.y, w * o.x, h * o.y);
            ctx.lineCap = 'round';
            ctx.lineWidth = 0.13;
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
            ctx.stroke(strands);
            ctx.lineWidth = 0.07;
            ctx.strokeStyle = '#F08A00';
            ctx.stroke(strands);
            ctx.restore();
        } else if (traced) {
            ctx.save();
            ctx.scale(w, h);
            ctx.globalAlpha = 0.85;
            traced.layers.forEach(layer => {
                ctx.fillStyle = layer.color;
                ctx.fill(new Path2D(layer.path), 'evenodd');
            });
            ctx.restore();
        }
    };

    // The canvas holds only the editable dots; it sits on top so it receives taps and drags.
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas || !surface.w) return;
        const dpr = window.devicePixelRatio || 1;
        canvas.width = surface.w * dpr;
        canvas.height = surface.h * dpr;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.scale(dpr, dpr);
        dots.forEach(p => {
            ctx.beginPath();
            ctx.arc(p.x * surface.w, p.y * surface.h, 5, 0, 2 * Math.PI);
            ctx.fillStyle = '#2E7D32';
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();
        });
    }, [dots, surface]);

    /** Recreation drawn the way it is made by hand: dots first, then the lines, then colour. */
    const recreation = () => {
        const { w: W, h: H } = surface;
        if (!W || !showRecreation) return null;
        if (scan?.lattice) {
            const { origin: o, u, v } = scan.lattice;
            const d = designPath(scan.design);
            return (
                <g key={replay} transform={`matrix(${W * u.x} ${H * u.y} ${W * v.x} ${H * v.y} ${W * o.x} ${H * o.y})`} fill="none" strokeLinecap="round" strokeLinejoin="round">
                    <path d={d} stroke="rgba(255,255,255,0.85)" strokeWidth={0.13} pathLength={1} className="kolam-draw" style={{ animationDelay: '0.8s' }} />
                    <path d={d} stroke="#F08A00" strokeWidth={0.07} pathLength={1} className="kolam-draw" style={{ animationDelay: '0.8s' }} />
                </g>
            );
        }
        if (traced && imageUrl) {
            const { w: tw, h: th } = tracedSize(traced);
            return (
                <g key={replay}>
                    <g className="fade-in">
                        {tracedDots(traced).map((p, i) => (
                            <circle key={i} cx={(p.x / tw) * W} cy={(p.y / th) * H} r={3} fill="#2E7D32" stroke="#fff" strokeWidth={1} />
                        ))}
                    </g>
                    <g transform={`scale(${W} ${H})`} fill="none" stroke="#F08A00" strokeWidth={2} className="fade-in" style={{ animationDelay: '1s' }}>
                        {traced.layers.map((l, i) => <path key={i} d={l.path} vectorEffect="non-scaling-stroke" />)}
                    </g>
                    <g transform={`scale(${W} ${H})`} opacity={overlay} className="fade-in" style={{ animationDelay: '2.2s' }}>
                        {traced.layers.map((l, i) => <path key={i} d={l.path} fill={l.color} fillRule="evenodd" />)}
                    </g>
                </g>
            );
        }
        return null;
    };

    // ------------------------------------------------------------ analysis

    const runAnalysis = async (source: File, manualDots?: Point[]) => {
        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        lastTry.current = null;
        setLoading(true);
        setError(null);
        setStatus(manualDots ? 'Recreating from your dots…' : 'Reading the design…');
        try {
            const data = await analyzeKolam(source, {
                preset, deskew, dots: manualDots, grid, signal: controller.signal,
                onBusy: (seconds, attempt) => setStatus(`Many people are reading photos right now. Trying again in ${seconds} seconds (${attempt}/3)…`),
            });
            setQuality(data.quality ?? null);
            setResemblance(data.resemblance ?? null);
            setRepairedUrl(data.image ?? null);
            setShowOriginal(false);
            if (data.image) setImageUrl(data.image);
            setDots(data.dots);
            if (data.design) {
                setTraced(null);
                setScan({ design: data.design, lattice: data.lattice });
            } else {
                setScan(null);
                const base = { palette: data.palette, width: data.width, height: data.height };
                const exact = data.layers.length ? { layers: data.layers, ...base } : null;
                const tidied = data.tidied?.length ? { layers: data.tidied, ...base } : null;
                setTracedSets(exact ? { exact, tidied } : null);
                setVariant('exact');
                setTraced(exact);
            }
            setMeta({ confidence: data.confidence, symmetry: data.symmetry, radial: data.radial, palette: data.palette });
            setReplay(r => r + 1);
            setStatus(data.message);
            setEdited(false);
            if (!manualDots) {
                setHistory([]);
                setFuture([]);
            }
        } catch (err) {
            if ((err as Error).name === 'AbortError') return;
            // Only our own friendly messages are shown; anything unexpected gets the generic one.
            setError(err instanceof AnalysisError ? err.message : analysisErrorMessage(-1));
            const kind: AnalysisErrorKind = err instanceof AnalysisError ? err.kind : 'unknown';
            lastTry.current = isRetryable(kind) ? { file: source, dots: manualDots, kind } : null;
            setStatus('You can still place dots by hand, or try another photo or image type.');
        } finally {
            if (abortRef.current === controller) setLoading(false);
        }
    };

    const loadImage = async (picked: File) => {
        lastTry.current = null;
        if (!picked.type.startsWith('image/')) {
            setError('Please choose a photo (PNG, JPEG or WebP).');
            return;
        }
        const upload = await shrinkImage(picked);
        if (!ACCEPTED_TYPES.includes(upload.type)) {
            setError('This photo format is not supported here. Please use a PNG, JPEG or WebP image.');
            return;
        }
        if (upload.size > MAX_UPLOAD_MB * 1024 * 1024) {
            setError(`Images must be smaller than ${MAX_UPLOAD_MB} MB.`);
            return;
        }
        if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = URL.createObjectURL(picked);
        setImageUrl(objectUrlRef.current);
        setOriginalUrl(objectUrlRef.current);
        setRepairedUrl(null);
        setShowOriginal(false);
        setQuality(null);
        setResemblance(null);
        setTracedSets(null);
        setFile(upload);
        setDots([]);
        setScan(null);
        setTraced(null);
        setMeta(null);
        setZoomIndex(0);
        void runAnalysis(upload);
    };

    // A photo sent over from another art form's reader is read here straight away.
    useEffect(() => {
        const sent = takeHandedOverPhoto();
        if (sent) void loadImage(sent);
    }, [tradition?.slug]); // eslint-disable-line react-hooks/exhaustive-deps

    const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
        const picked = e.target.files?.[0];
        e.target.value = '';
        if (picked) void loadImage(picked);
    };

    const loadSample = async () => {
        const svg = tradition
            ? presetSvg(tradition.designs[0].spec)
            : designToSvg(makeSingleLine(diamondDesign(5)), { background: '#ffffff', stroke: '#1f1f1f', dot: '#1f1f1f' });
        void loadImage(new File([await svgToPng(svg)], `sample-${tradition?.slug ?? 'kolam'}.png`, { type: 'image/png' }));
    };

    const clearImage = () => {
        abortRef.current?.abort();
        setImageUrl(null);
        setOriginalUrl(null);
        setRepairedUrl(null);
        setQuality(null);
        setResemblance(null);
        setTracedSets(null);
        setFile(null);
        setMeta(null);
        setTraced(null);
        setHistory([]);
        setFuture([]);
        setEdited(false);
    };

    const openFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const picked = e.target.files?.[0];
        e.target.value = '';
        if (!picked) return;
        try {
            const parsed = parseKolamFile(JSON.parse(await picked.text()));
            if (!parsed) throw new Error('invalid');
            clearImage();
            open(parsed);
            setError(null);
            setStatus(`Opened ${picked.name}. Its design is now in the Design Studio.`);
        } catch {
            setError('That file is not a valid .kolam.json file.');
        }
    };

    const recreate = () => {
        if (scan) {
            k.setUseScan(true);
            k.setMode('kolam');
        } else if (traced) {
            k.setMode('traced');
        }
        openStudio('generator');
    };

    const makeSimilar = () => {
        if (scan) {
            // Same kind of dot grid, drawn fresh in the studio.
            const pattern = rowPattern(scan.design).split('-').map(Number);
            const diamond = pattern.length > 2 && pattern[0] < pattern[Math.floor(pattern.length / 2)];
            k.setUseScan(false);
            k.setShape(diamond ? 'diamond' : 'square');
            k.setSize(Math.max(scan.design.rows, scan.design.cols));
            k.setSingleLine(countLoops(scan.design) === 1);
            k.setMode('kolam');
        } else {
            k.makeSimilar(meta?.radial?.order ?? 8, meta?.palette ?? []);
        }
        openStudio('generator');
    };

    const chooseVariant = (next: 'exact' | 'tidied') => {
        if (!tracedSets) return;
        setVariant(next);
        setTraced(next === 'tidied' && tracedSets.tidied ? tracedSets.tidied : tracedSets.exact);
        setReplay(r => r + 1);
    };

    const shownImage = showOriginal && originalUrl ? originalUrl : imageUrl;

    // ------------------------------------------------------------ dot editing

    const changeDots = (next: Point[], message: string) => {
        setHistory(h => [...h.slice(-49), dots]);
        setFuture([]);
        setDots(next);
        setEdited(true);
        setStatus(message);
    };

    const pointerPosition = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        return { point: { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) }, rect };
    };

    const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const { point, rect } = pointerPosition(e);
        const index = dots.findIndex(d => Math.hypot((d.x - point.x) * rect.width, (d.y - point.y) * rect.height) < HIT_RADIUS_PX);
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = { index, before: dots, start: point, moved: false };
    };

    const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.index < 0) return;
        const { point, rect } = pointerPosition(e);
        if (!drag.moved && Math.hypot((point.x - drag.start.x) * rect.width, (point.y - drag.start.y) * rect.height) < 3) return;
        drag.moved = true;
        setDots(drag.before.map((d, i) => (i === drag.index ? point : d)));
    };

    const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
        const drag = dragRef.current;
        dragRef.current = null;
        if (!drag) return;
        if (drag.index < 0) {
            changeDots([...dots, pointerPosition(e).point], `Added a dot · ${dots.length + 1} dots.`);
        } else if (drag.moved) {
            setHistory(h => [...h.slice(-49), drag.before]);
            setFuture([]);
            setEdited(true);
            setStatus('Moved a dot.');
        } else {
            changeDots(drag.before.filter((_, i) => i !== drag.index), `Removed a dot · ${dots.length - 1} dots.`);
        }
    };

    const onPointerCancel = () => {
        const drag = dragRef.current;
        dragRef.current = null;
        if (drag?.moved) setDots(drag.before);
    };

    const undo = () => {
        const previous = history[history.length - 1];
        if (!previous) return;
        setHistory(h => h.slice(0, -1));
        setFuture(f => [dots, ...f]);
        setDots(previous);
        setEdited(true);
    };

    const redo = () => {
        const next = future[0];
        if (!next) return;
        setFuture(f => f.slice(1));
        setHistory(h => [...h, dots]);
        setDots(next);
        setEdited(true);
    };

    const exportOverlay = () => {
        const canvas = canvasRef.current;
        const img = imageRef.current;
        if (!canvas || !img) return;
        const out = document.createElement('canvas');
        out.width = canvas.width;
        out.height = canvas.height;
        const ctx = out.getContext('2d')!;
        ctx.drawImage(img, 0, 0, out.width, out.height);
        if (showRecreation) paintRecreation(ctx, out.width, out.height);
        ctx.drawImage(canvas, 0, 0);
        out.toBlob(blob => blob && downloadBlob(blob, `kolam-overlay-${Date.now()}.png`), 'image/png');
    };

    // ------------------------------------------------------------ view

    return (
        <section className={`${tradition ? 'py-12' : 'py-20'} px-4 container mx-auto`}>
            {!tradition && (
                <>
                    <SectionHeading title="Read a Design" className="mb-4" />
                    <p className="text-center text-muted mb-12 max-w-2xl mx-auto">
                        Photograph a kolam, rangoli, alpana or muggulu. {BRAND} finds the dots, the symmetry and the colours, and recreates the design so you can draw it again.
                    </p>
                </>
            )}

            <div className="max-w-6xl mx-auto space-y-8">
                <Card>
                    <div
                        className="grid md:grid-cols-[1.3fr_1fr] gap-6 items-end"
                        onDragOver={e => e.preventDefault()}
                        onDrop={e => {
                            e.preventDefault();
                            const dropped = e.dataTransfer.files?.[0];
                            if (dropped) void loadImage(dropped);
                        }}
                    >
                        <div className="space-y-3">
                            <Label htmlFor="kolam-upload" className="text-base">{t('reader.yourPhoto')}</Label>
                            <div className="flex flex-wrap gap-2">
                                <Button size="sm" onClick={() => cameraInputRef.current?.click()} disabled={loading}>{t('reader.takePhoto')}</Button>
                                <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" onChange={onPick} className="hidden" />
                                <Button size="sm" variant="secondary" onClick={loadSample} disabled={loading}>{t('reader.sample')}</Button>
                            </div>
                            <input
                                id="kolam-upload"
                                type="file"
                                accept="image/*"
                                onChange={onPick}
                                className="block w-full text-sm text-muted file:mr-4 file:py-2.5 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-kaavi/10 file:text-kaavi hover:file:bg-kaavi/20 cursor-pointer"
                            />
                            <p className="text-xs text-muted">Or drop a photo here. Stand directly above the design, in daylight, with all of it in the frame.</p>
                            <p className="text-xs text-muted">Your photo is read and deleted straight away. <a className="text-kaavi underline inline-block py-3 -my-3" href="/privacy.html#photos">How photos are handled</a></p>
                        </div>
                        <div className="space-y-3">
                            <div>
                                <Label htmlFor="preset">{t('reader.kindOfPhoto')}</Label>
                                <select
                                    id="preset"
                                    value={preset}
                                    onChange={e => setPreset(e.target.value as AnalysisPreset)}
                                    className="w-full p-2 bg-white border border-kaavi/30 rounded-lg text-ink"
                                >
                                    {ANALYSIS_PRESETS.map(option => <option key={option} value={option}>{PRESET_LABELS[option]}</option>)}
                                </select>
                            </div>
                            <label className="flex min-h-10 items-center gap-2 text-sm text-ink">
                                <input type="checkbox" checked={deskew} onChange={e => setDeskew(e.target.checked)} className="accent-kaavi" />
                                {t('reader.straighten')}
                            </label>
                        </div>
                    </div>
                    <div className="mt-4 space-y-2" aria-live="polite">
                        {loading && <p className="text-kaavi animate-pulse">{lang === 'en' && tradition ? `Reading your ${tradition.name.toLowerCase()}…` : t('reader.reading')}</p>}
                        {error && (
                            <div role="alert" className="flex flex-wrap items-center gap-x-4 gap-y-2 text-kumkum text-sm bg-kumkum/10 px-4 py-2 rounded">
                                <p>{error}</p>
                                {!loading && lastTry.current && (
                                    <Button size="sm" variant="secondary" onClick={() => lastTry.current && void runAnalysis(lastTry.current.file, lastTry.current.dots)}>Try again</Button>
                                )}
                            </div>
                        )}
                        <p className="text-sm text-muted">{status}</p>
                        {lang === 'en' && tradition && (scan || traced) && !loading && (
                            <p className="text-sm text-ink" data-testid="culture-next">
                                <strong>{kit.verb[0].toUpperCase() + kit.verb.slice(1)} it:</strong> {tradition.materials}
                            </p>
                        )}
                        {resemblance && !loading && (() => {
                            const best = resemblance.ranked[0];
                            const match = best && best.score >= 0.3 ? traditionBySlug(best.slug) : undefined;
                            if (!match) return null;
                            const second = resemblance.ranked[1] && resemblance.ranked[1].score >= 0.3 ? traditionBySlug(resemblance.ranked[1].slug) : undefined;
                            const here = tradition?.slug === match.slug;
                            return (
                                <div className="text-sm rounded-xl border border-kaavi/20 bg-paper px-4 py-3 space-y-1" data-testid="resemblance">
                                    <p className="text-ink">
                                        {here
                                            ? <>This looks like <strong>{match.name}</strong>, the art form you are in.</>
                                            : <>This picture looks {tradition ? (resemblance.sure ? 'closer' : 'a little closer') : (resemblance.sure ? 'closest' : 'a little closer')} to <strong>{match.name}</strong>{tradition ? <> than to {tradition.name}</> : null}.</>}
                                    </p>
                                    {best.reasons.length > 0 && <p className="text-muted">Because of {best.reasons.join(', ')}.</p>}
                                    {!resemblance.sure && second && <p className="text-muted">It could also be {second.name}. This is a resemblance, not a certainty.</p>}
                                    {!here && (
                                        <Button type="button" variant="secondary" onClick={() => { if (file) handOverPhoto(file); navigate(readerPath(match.slug)); }}>
                                            Read it as {match.name}
                                        </Button>
                                    )}
                                </div>
                            );
                        })()}
                        {quality && (quality.fixes.length > 0 || quality.tips.length > 0 || quality.fidelity != null) && (
                            <div className="text-sm rounded-xl border border-kaavi/20 bg-paper px-4 py-3 space-y-1" data-testid="photo-quality">
                                {quality.fixes.length > 0 && (
                                    <p className="text-ink">
                                        <strong>{t('reader.repaired')}</strong> ({Math.round(quality.score * 100)}% to {Math.round(quality.scoreAfter * 100)}%): {quality.fixes.join(', ').toLowerCase()}.
                                    </p>
                                )}
                                {quality.fidelity != null && (
                                    <p className="text-ink">{t('reader.matches')}: <strong>{Math.round(quality.fidelity * 100)}%</strong></p>
                                )}
                                {quality.tips.map((tip, i) => <p key={`${i}-${tip}`} className="text-muted">Tip: {tip}</p>)}
                            </div>
                        )}
                    </div>
                </Card>

                <div className="grid lg:grid-cols-[1.4fr_1fr] gap-8 items-start">
                    <Card>
                        {hasSurface ? (
                            <>
                                <div className="flex flex-wrap gap-2 mb-4">
                                    <Button variant="secondary" size="sm" onClick={undo} disabled={!history.length}>{t('reader.undo')}</Button>
                                    <Button variant="secondary" size="sm" onClick={redo} disabled={!future.length}>{t('reader.redo')}</Button>
                                    <Button variant="secondary" size="sm" onClick={() => scan?.lattice && changeDots(snapToLattice(scan.lattice, dots), 'Snapped the dots onto the grid.')} disabled={!scan?.lattice || !dots.length}>Snap to grid</Button>
                                    <Button variant="secondary" size="sm" onClick={() => changeDots([], 'Cleared all dots.')} disabled={!dots.length}>Clear dots</Button>
                                    <Button variant="secondary" size="sm" onClick={() => setZoomIndex(z => (z + 1) % ZOOM_LEVELS.length)}>Zoom {zoom}×</Button>
                                    <Button variant="secondary" size="sm" onClick={() => setReplay(r => r + 1)} disabled={!scan && !traced}>{t('reader.replay')}</Button>
                                    {tracedSets?.tidied && (
                                        <div className="inline-flex rounded-full border border-kaavi/30 overflow-hidden text-sm" role="group" aria-label="Which version of the design to show">
                                            {(['exact', 'tidied'] as const).map(v => (
                                                <button
                                                    key={v}
                                                    type="button"
                                                    aria-pressed={variant === v}
                                                    onClick={() => chooseVariant(v)}
                                                    className={`px-3 py-1 ${variant === v ? 'bg-kaavi text-white' : 'text-kaavi hover:bg-kaavi/10'}`}
                                                >
                                                    {v === 'exact' ? t('reader.asDrawn') : t('reader.tidied')}
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                    {repairedUrl && originalUrl && (
                                        <Button variant="secondary" size="sm" onClick={() => setShowOriginal(v => !v)} aria-pressed={showOriginal}>
                                            {showOriginal ? 'Showing your photo' : 'Showing repaired photo'}
                                        </Button>
                                    )}
                                    {traced && (
                                        <label className="flex min-h-10 items-center gap-2 text-sm text-ink">
                                            {t('reader.compare')}
                                            <input type="range" min={0} max={1} step={0.05} value={overlay} onChange={e => setOverlay(Number(e.target.value))} className="accent-kaavi w-24 h-10 -my-3" aria-label={t('reader.compare')} />
                                        </label>
                                    )}
                                    <label className="flex min-h-10 items-center gap-2 text-sm text-ink ml-auto">
                                        <input type="checkbox" checked={showRecreation} onChange={e => setShowRecreation(e.target.checked)} className="accent-kaavi" />
                                        Show recreation
                                    </label>
                                </div>
                                <div className="w-full overflow-auto max-h-[75vh] rounded-xl bg-sand/60 border border-kaavi/10">
                                    <div ref={surfaceRef} className="relative" style={{ width: `${zoom * 100}%` }}>
                                        {shownImage
                                            ? <img ref={imageRef} src={shownImage} alt="Your design" className="block w-full h-auto select-none pointer-events-none" draggable={false} />
                                            : <div className="w-full aspect-square" />}
                                        <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox={`0 0 ${surface.w || 1} ${surface.h || 1}`} aria-hidden>
                                            {recreation()}
                                        </svg>
                                        <canvas
                                            ref={canvasRef}
                                            onPointerDown={onPointerDown}
                                            onPointerMove={onPointerMove}
                                            onPointerUp={onPointerUp}
                                            onPointerCancel={onPointerCancel}
                                            className="absolute inset-0 w-full h-full cursor-crosshair touch-none"
                                        />
                                    </div>
                                </div>
                                <p className="mt-3 text-xs text-muted">
                                    Tap to add a missed dot, tap a dot to remove it, drag to move it. Then recreate the design from your corrected dots.
                                </p>
                                <div className="flex flex-wrap gap-2 mt-4">
                                    <Button size="sm" onClick={() => file && runAnalysis(file, dots)} disabled={!file || !edited || loading || dots.length < 4}>
                                        {t('reader.recreate')}
                                    </Button>
                                    <Button variant="secondary" size="sm" onClick={exportOverlay} disabled={!imageUrl}>{t('reader.savePng')}</Button>
                                </div>
                            </>
                        ) : (
                            <div className="aspect-video flex items-center justify-center text-center text-muted border-2 border-dashed border-kaavi/25 rounded-xl p-6">
                                Your photo will appear here, with the dots it found and the recreated lines drawn on top.
                            </div>
                        )}
                    </Card>

                    <div className="space-y-8">
                        <DesignPrinciples
                            scan={scan}
                            imageSymmetry={meta?.symmetry ?? null}
                            radial={meta?.radial ?? null}
                            palette={meta?.palette ?? []}
                            confidence={meta?.confidence ?? null}
                            onRecreate={recreate}
                            onSimilar={makeSimilar}
                            onDraw={() => { recreate(); openStudio('walkthrough'); }}
                        />

                        {canSave && (
                        <Card>
                            <div className="flex items-center justify-between mb-4 gap-2">
                                <h3 className="font-heading text-xl text-kaavi">Saved {savedName}s</h3>
                                <div className="flex gap-1 text-sm font-semibold">
                                    <button className="min-h-10 min-w-10 px-2 text-kaavi disabled:text-muted/50" onClick={save} disabled={!scan && !dots.length}>Save</button>
                                    <button className="min-h-10 min-w-10 px-2 text-kaavi disabled:text-muted/50" onClick={() => downloadKolamFile(currentFile())} disabled={!scan && !dots.length}>Export</button>
                                    <button className="min-h-10 min-w-10 px-2 text-kaavi" onClick={() => jsonInputRef.current?.click()}>Import</button>
                                </div>
                            </div>
                            <input ref={jsonInputRef} type="file" accept=".json,application/json" onChange={openFile} className="hidden" />
                            <div className="space-y-2 max-h-80 overflow-auto">
                                {saved.length === 0 && <p className="text-sm text-muted">Saved {savedName}s stay in this browser. Export a .kolam.json file to share one.</p>}
                                {saved.map(item => (
                                    <div key={item.id} className="flex items-center justify-between gap-3 border border-kaavi/15 rounded-xl p-3 bg-paper">
                                        <div>
                                            <p className="text-sm text-ink">{item.design.rows}×{item.design.cols} · {countLoops(item.design)} line(s)</p>
                                            <p className="text-xs text-muted">{new Date(item.createdAt).toLocaleString()}</p>
                                        </div>
                                        <div className="flex gap-3 text-xs font-semibold">
                                            <button className="text-kaavi" onClick={() => { clearImage(); open(item); setStatus('Opened a saved kolam.'); }}>Open</button>
                                            <button className="text-kumkum" onClick={() => remove(item.id)}>Delete</button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </Card>
                        )}
                    </div>
                </div>
            </div>
        </section>
    );
};

export default KolamAnalyzer;
