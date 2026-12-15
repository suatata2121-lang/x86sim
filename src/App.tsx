import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { assemble } from './core/assembler'
import { Cpu, type CpuSnapshot } from './core/cpu'
import type { AssembleError, Flags, PendingInput, Reg16 } from './core/types'
import { RegisterView } from './components/RegisterView'
import { MemoryView } from './components/MemoryView'
import { CodeEditor } from './components/CodeEditor'
import { DevicesView } from './components/Devices'
import { StackView } from './components/StackView'
import { ProfilerView } from './components/ProfilerView'
import { GraderView } from './components/GraderView'
import { FeedbackDialog } from './components/FeedbackDialog'
import { HelpDialog } from './components/HelpDialog'
import { AccountDialog } from './components/AccountDialog'
import { HintLadder } from './components/HintLadder'
import { WhatChanged, describeStep, type StepChange } from './components/WhatChanged'
import { SOLUTION_AFTER_FAILS, useHintLadder } from './backend/hints'
import { useChallenges } from './backend/challenges'
import { ChallengePanel } from './components/ChallengePanel'
import { ReviewCard } from './components/ReviewCard'
import { reviewDue, useModuleDoneDates } from './backend/reviews'
import { effectiveDates, useInstructorFeedback, useSchedule } from './backend/schedule'
import { AdminView } from './components/AdminView'
import { LearnSidebar, LearnDetail, useLearnNav } from './components/LearnView'
import { ErrorBoundary } from './components/ErrorBoundary'
import { LearningPathCard, conceptTitle } from './components/LearningPathCard'
import { flashTarget, useClickLock } from './components/navFeedback'
import {
  ASSIGNMENT_TITLES, ModuleItemList, TASK_NAMES, itemKey, moduleItems, taskPositionLabel, type PathActions,
} from './components/ModuleItems'
import { QuizDialog } from './components/QuizDialog'
import { ObserveView } from './components/ObserveView'
import { EXAMPLES } from './examples'
import { CURRICULUM, type Assignment } from './curriculum'
import { HARDWARE_REFERENCE } from './hardwareReference'
import { NUMBERING_REFERENCE } from './numberingSystems'
import {
  LEARNING_PATH, STEPS, currentModule, interactiveParts, isModuleDone, isUnlocked, moduleForPage, nextStep, predictQuestions,
  quizBlockers, unreadConcepts, type AsidePanel, type ConceptRef, type LearningModule, type PathProgress,
} from './learningPath'
import { PredictDialog } from './components/PredictDialog'
import { ReflectDialog } from './components/ReflectDialog'
import { PlacementDialog, Tour } from './components/Onboarding'
import { PLACEMENT_PASS } from './placement'
import { findQuiz } from './quizzes'
import { gradeSource, type GradeReport } from './core/grader'
import { backendEnabled } from './backend/client'
import { useAuth } from './backend/auth'
import { unreadNotices, useMyFeedback } from './backend/feedback'
import { fetchCompletedAssignments, recordAttempt, trackActivity, useStudySession } from './backend/tracking'
import { useModuleProgress } from './backend/moduleProgress'
import { useNotes } from './backend/notes'
import { NotesPanel } from './components/NotesPanel'
import { AddToNotes } from './components/AddToNotes'
import { PageHighlights, captureSelection } from './components/PageHighlights'
import { useHighlights, type HighlightColor, type StudentHighlight } from './backend/highlights'
import './App.css'

const DEFAULT_EXAMPLE_ID = 'array-sum'
const ANIMATE_INTERVAL_MS = 150
const MAX_STEP_HISTORY = 200
const THEME_STORAGE_KEY = 'x86sim-theme'
const COMPLETED_ASSIGNMENTS_KEY = 'x86sim-completed-assignments'
const PATH_CARD_HIDDEN_KEY = 'x86sim-path-card-hidden'
const FOCUS_MODE_KEY = 'x86sim-focus-mode'
const NOTES_OPEN_KEY = 'x86sim-notes-open'
// Only the Learn tab is restored on load; the other modes need an editor tab that isn't saved.
const LEARN_OPEN_KEY = 'x86sim-learn-open'
const ALL_ASSIGNMENTS: Assignment[] = CURRICULUM.flatMap((s) => s.tasks.flatMap((t) => t.assignments))
const BLANK_SOURCE = '; Write your code here.\n; Need inspiration? Check the Examples or Learn tabs on the left.\n\n'

type SourceMode = 'new' | 'examples' | 'learn'

type AsideTab = AsidePanel
const ASIDE_TABS: { id: AsideTab; label: string }[] = [
  { id: 'registers', label: 'Registers' },
  { id: 'stack', label: 'Stack' },
  { id: 'devices', label: 'Devices' },
  { id: 'memory', label: 'Memory' },
  { id: 'profiler', label: 'Profiler' },
]

interface Tab {
  id: string
  title: string
  source: string
  breakpoints: Set<number>
  /** Set on a task's tab: a task has one tab, and its code is kept as a draft (#102). */
  assignmentId?: string
}

// Open task tabs at most; the oldest closes first. Its code stays as a draft.
const MAX_TASK_TABS = 3
const DRAFTS_KEY = 'x86sim-task-drafts'

// Per user, since lab computers are shared. Storage can be missing or throw;
// then a reopened task starts from its starter code, as before.
function loadDrafts(key: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : {}
    return parsed && typeof parsed === 'object' ? parsed as Record<string, string> : {}
  } catch {
    return {}
  }
}

// Non-task tabs (Untitled, examples, snippets) in order, so a reload or a
// crash does not lose free code (#119). Per user, like the drafts.
const FREE_TABS_KEY = 'x86sim-free-tabs'
const FREE_TABS_SAVE_DELAY_MS = 500

function loadFreeTabs(key: string): Tab[] {
  try {
    const raw = window.localStorage.getItem(key)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((t): t is { title: string; source: string } =>
        !!t && typeof t.title === 'string' && typeof t.source === 'string')
      .map((t) => makeTab(t.title, t.source))
  } catch {
    return []
  }
}

function writeFreeTabs(key: string, tabs: Tab[]) {
  try {
    window.localStorage.setItem(key, JSON.stringify(tabs.map((t) => ({ title: t.title, source: t.source }))))
  } catch {
    // Not saved; the code is still in its open tab.
  }
}

const moduleOfTask = (assignmentId: string) => LEARNING_PATH.find((m) => m.assignments.includes(assignmentId))?.id ?? null

let nextTabId = 1
function newTabId() {
  return `tab-${nextTabId++}`
}

function makeTab(title: string, source: string): Tab {
  return { id: newTabId(), title, source, breakpoints: new Set() }
}

function loadCompletedAssignments(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COMPLETED_ASSIGNMENTS_KEY)
    return raw ? new Set(JSON.parse(raw)) : new Set()
  } catch {
    return new Set()
  }
}

// quiz_missing rows as the checklist names them. Interactive parts
// (move-it-1, ...) fold into their checklist row.
function missingLabels(module: LearningModule, rows: { kind: string; item: string }[]): string[] {
  const labels = rows.map(({ kind, item }) => {
    if (kind === 'quiz') {
      const i = LEARNING_PATH.findIndex((m) => m.id === item)
      return i >= 0 ? `Pass the Module ${i} quiz (${LEARNING_PATH[i].title})` : `Pass the ${item} quiz`
    }
    if (kind === 'concept') return `Read: ${conceptTitle(module.concepts.find((c) => c.id === item) ?? { section: 'hardware', id: item })}`
    if (kind === 'assignment') return `Pass: ${ALL_ASSIGNMENTS.find((a) => a.id === item)?.title ?? item} (press Run Tests again if you already passed it)`
    const row = module.interactives?.find((x) => x.id === item || x.parts?.includes(item))
    return row ? row.label.replace(/\s*\(\{n\}\/\d+\)/, '') : item
  })
  return [...new Set(labels)]
}

export default function App() {
  const [tabs, setTabs] = useState<Tab[]>(() => [makeTab('Untitled', BLANK_SOURCE)])
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0].id)
  const [mode, setMode] = useState<SourceMode>(() => {
    try {
      return window.localStorage.getItem(LEARN_OPEN_KEY) === '1' ? 'learn' : 'new'
    } catch {
      return 'new'
    }
  })
  const [asideTab, setAsideTab] = useState<AsideTab>('registers')
  const [selectedExampleId, setSelectedExampleId] = useState(DEFAULT_EXAMPLE_ID)
  const [activeAssignmentId, setActiveAssignmentId] = useState<string | null>(null)
  // Tasks passed in this browser. For a signed-in student only the passes
  // saved on the server count (quiz_ready checks those), so a pass made
  // signed out or whose save failed can't show as done (#85).
  const [localCompleted, setLocalCompleted] = useState<Set<string>>(loadCompletedAssignments)
  // null until loaded, or when it couldn't be read: then the local set stands in.
  const [serverCompleted, setServerCompleted] = useState<Set<string> | null>(null)
  // The Run Tests result whose attempt could not be saved.
  const [unsavedReport, setUnsavedReport] = useState<GradeReport | null>(null)
  const learnNav = useLearnNav()
  const [gradeReport, setGradeReport] = useState<GradeReport | null>(null)
  const [errors, setErrors] = useState<AssembleError[]>([])
  const cpuRef = useRef(new Cpu())
  const [regs, setRegs] = useState<Record<Reg16, number>>(cpuRef.current.regs)
  const [flags, setFlags] = useState<Flags>(cpuRef.current.flags)
  const [output, setOutput] = useState('')
  const [halted, setHalted] = useState(false)
  const [assembled, setAssembled] = useState(false)
  const [currentLine, setCurrentLine] = useState<number | null>(null)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [hitBreakpoint, setHitBreakpoint] = useState(false)
  const [waitingForInput, setWaitingForInput] = useState<PendingInput | null>(null)
  const [inputValue, setInputValue] = useState('')
  const [isAnimating, setIsAnimating] = useState(false)
  const [cpuGeneration, setCpuGeneration] = useState(0)
  const [theme, setTheme] = useState<'light' | 'dark'>(() => (
    window.localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark'
  ))
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  // Reopened from the "account isn't active yet" note (#62).
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [adminOpen, setAdminOpen] = useState(false)
  const auth = useAuth()
  const userId = auth.session?.user.id ?? null
  const completedAssignments = userId && serverCompleted ? serverCompleted : localCompleted
  // Passed here but missing on the server: the checklist says to run the tests again.
  const unsavedAssignments = useMemo(
    () => new Set(userId && serverCompleted ? [...localCompleted].filter((id) => !serverCompleted.has(id)) : []),
    [userId, serverCompleted, localCompleted],
  )
  const myFeedback = useMyFeedback(backendEnabled ? userId : null)
  // A short notice when a reply or status change arrives (#64); each one is
  // announced once per visit, the badge stays until the feedback is opened.
  const [feedbackNotice, setFeedbackNotice] = useState<string[] | null>(null)
  const announcedFeedback = useRef(new Set<string>())
  useEffect(() => {
    if (!userId || feedbackOpen) return
    const fresh = myFeedback.unread.filter((i) => {
      const key = `${i.id}:${i.status_changed_at}:${i.feedback_messages.length}`
      if (announcedFeedback.current.has(key)) return false
      announcedFeedback.current.add(key)
      return true
    })
    if (fresh.length > 0) setFeedbackNotice([...new Set(fresh.flatMap((i) => unreadNotices(i, userId)))])
  }, [myFeedback.unread, userId, feedbackOpen])
  useEffect(() => {
    if (!feedbackNotice) return
    const timer = window.setTimeout(() => setFeedbackNotice(null), 10_000)
    return () => window.clearTimeout(timer)
  }, [feedbackNotice])
  const hintLadder = useHintLadder(userId, activeAssignmentId)
  const challenges = useChallenges(userId)
  const scheduleRows = useSchedule(userId)
  const instructorFeedback = useInstructorFeedback(userId)
  useStudySession(userId)
  const moduleProgress = useModuleProgress(userId)
  const pathProgress: PathProgress = useMemo(
    () => ({
      completed: completedAssignments,
      // A placement score of 6+ (when the student chose to skip ahead) counts as passing Module 0's quiz.
      quizzesPassed: auth.profile?.placement_credit ? new Set(moduleProgress.quizzesPassed).add('m0') : moduleProgress.quizzesPassed,
      reads: moduleProgress.reads,
      interactives: moduleProgress.interactives,
      predicted: moduleProgress.predicted,
    }),
    [
      completedAssignments, moduleProgress.quizzesPassed, moduleProgress.reads, moduleProgress.interactives,
      moduleProgress.predicted, auth.profile?.placement_credit,
    ],
  )
  // Every interactive item done, whichever module recorded it (for the ✓ on Learn pages).
  const interactivesDone = useMemo(
    () => new Set([...moduleProgress.interactives.values()].flatMap((ids) => [...ids])),
    [moduleProgress.interactives],
  )
  // The "What to watch" note of an example opened from a module's Observe step.
  // The Observe step's "What to watch" box above the editor: the module's
  // watch line and guide list, and the button that moves on to its next step.
  const [watchNote, setWatchNote] = useState<{ title: string; text?: string; guide?: string[]; moduleId?: string } | null>(null)
  // The one-screen Observe viewer (#27), opened from a module whose Observe
  // panel is the registers; it replaces the editor, toolbar and side panel.
  const [observe, setObserve] = useState<{ moduleId: string; exampleId: string } | null>(null)
  const [observeCardOpen, setObserveCardOpen] = useState(false)
  const [quizModuleId, setQuizModuleId] = useState<string | null>(null)
  // The open quiz shows the passed attempt's answers instead of drawing (#99).
  const [quizReview, setQuizReview] = useState(false)
  // "Next" buttons outside the card: one click at a time (#102).
  const [navLocked, lockNav] = useClickLock()
  const [predictModuleId, setPredictModuleId] = useState<string | null>(null)
  const [reflectModuleId, setReflectModuleId] = useState<string | null>(null)
  // Review cards (#15): a finished module's question comes back after 14 and
  // 28 days. The card is frozen once answered so its result stays on screen.
  const doneModuleIds = useMemo(
    () => LEARNING_PATH.filter((m) => isModuleDone(m, pathProgress, moduleProgress.rows.get(m.id)?.step)).map((m) => m.id),
    [pathProgress, moduleProgress.rows],
  )
  const doneDates = useModuleDoneDates(userId, doneModuleIds, moduleProgress.rows)
  const [answeredReview, setAnsweredReview] = useState<{ moduleId: string; questionId: string } | null>(null)
  const reviewModule = LEARNING_PATH.find(
    (m) => doneModuleIds.includes(m.id) && predictQuestions(m).length > 0 &&
      reviewDue(doneDates[m.id], moduleProgress.reviewCounts.get(m.id) ?? 0),
  )
  const reviewCard = (() => {
    if (answeredReview) {
      const m = LEARNING_PATH.find((x) => x.id === answeredReview.moduleId)
      const q = m && predictQuestions(m).find((x) => x.id === answeredReview.questionId)
      return m && q ? { module: m, question: q, answered: true } : null
    }
    if (!reviewModule) return null
    const qs = predictQuestions(reviewModule)
    const wrong = moduleProgress.wrongPredicted.get(reviewModule.id)
    const count = moduleProgress.reviewCounts.get(reviewModule.id) ?? 0
    return { module: reviewModule, question: qs.find((q) => wrong?.has(q.id)) ?? qs[count % qs.length], answered: false }
  })()

  // First sign-in (#14): the tour, then the placement quiz. Only for a
  // student whose profile says it hasn't been done (null, not undefined:
  // undefined means the column doesn't exist yet).
  // 'tour-again' is the Help menu's replay (#72): the same tour, no placement quiz after it.
  const [onboarding, setOnboarding] = useState<'tour' | 'tour-again' | 'placement' | null>(null)
  const [helpMenuOpen, setHelpMenuOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const helpMenuRef = useRef<HTMLDivElement>(null)
  const onboardingStarted = useRef(false)
  const needsOnboarding = backendEnabled && auth.profile?.role === 'student' && auth.profile.onboarded_at === null
  const [pathCardHidden, setPathCardHidden] = useState(() => window.localStorage.getItem(PATH_CARD_HIDDEN_KEY) === '1')
  const animTimerRef = useRef<number | null>(null)
  const stepHistoryRef = useRef<CpuSnapshot[]>([])
  const [canStepBack, setCanStepBack] = useState(false)

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0]
  const source = activeTab.source
  const breakpoints = activeTab.breakpoints
  // Step, Run and Animate assemble first when the code is new or edited
  // (#27), so they only wait on a running program, not on the Assemble button.
  const assembledSourceRef = useRef<string | null>(null)
  const [stepChange, setStepChange] = useState<StepChange | null>(null)
  // My Notes (#71): open state remembered; null module = the one the student is on.
  const notesStore = useNotes(userId)
  const highlightsStore = useHighlights(userId)
  // A highlight picked in My Notes, scrolled to once its page is drawn.
  const [scrollToHighlight, setScrollToHighlight] = useState<string | null>(null)
  const clearScrollToHighlight = useCallback(() => setScrollToHighlight(null), [])
  const [notesOpen, setNotesOpen] = useState(() => {
    try {
      return window.localStorage.getItem(NOTES_OPEN_KEY) === '1'
    } catch {
      return false
    }
  })
  const [notesModuleId, setNotesModuleId] = useState<string | null>(null)
  // Focus mode (#73): only the task, the editor and the registers. Remembered,
  // but it only applies while an assignment is open in the editor.
  const [focusMode, setFocusMode] = useState(() => {
    try {
      return window.localStorage.getItem(FOCUS_MODE_KEY) === '1'
    } catch {
      return false
    }
  })
  const needsAssemble = !assembled || assembledSourceRef.current !== source
  const canRun = (needsAssemble || !halted) && !waitingForInput && !isAnimating

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  }, [theme])

  useEffect(() => {
    try {
      window.localStorage.setItem(LEARN_OPEN_KEY, mode === 'learn' ? '1' : '0')
    } catch {
      // ignore (e.g. private browsing with storage disabled)
    }
  }, [mode])

  // Progress made on another device (or before clearing the browser) comes
  // back from the server once the student signs in.
  useEffect(() => {
    setServerCompleted(null)
    if (!userId) return
    let cancelled = false
    fetchCompletedAssignments(userId).then((ids) => {
      if (cancelled || ids === null) return
      setServerCompleted(new Set(ids))
      setLocalCompleted((prev) => (ids.every((id) => prev.has(id)) ? prev : new Set([...prev, ...ids])))
    })
    return () => {
      cancelled = true
    }
  }, [userId])

  useEffect(() => {
    if (!auth.isAdmin) setAdminOpen(false)
  }, [auth.isAdmin])

  useEffect(() => {
    return () => {
      if (animTimerRef.current !== null) window.clearInterval(animTimerRef.current)
    }
  }, [])

  // Task code, saved as it is typed, so a task's tab can close (#102).
  const draftsKey = `${DRAFTS_KEY}:${userId ?? 'guest'}`
  const freeTabsKey = `${FREE_TABS_KEY}:${userId ?? 'guest'}`
  // Whose code the open tabs hold. Until the signed-in user is known, and
  // right after the user changes, the tabs are not theirs: nothing is saved
  // then, or one user's code would land under another's key.
  const [tabsOwner, setTabsOwner] = useState<string | null>(null)
  const tabsOwnerKnown = !backendEnabled || auth.ready
  const owner = userId ?? 'guest'

  useEffect(() => {
    if (!tabsOwnerKnown || tabsOwner === owner) return
    const restored = loadFreeTabs(freeTabsKey)
    // On the first load a task opened meanwhile stays; on a change of user
    // every tab goes, since all of it is the previous user's code.
    const keptTasks = tabsOwner === null ? tabs.filter((t) => t.assignmentId) : []
    const next = [...restored, ...keptTasks]
    if (!next.length) next.push(makeTab('Untitled', BLANK_SOURCE))
    setTabs(next)
    setTabsOwner(owner)
    if (!next.some((t) => t.id === activeTabId)) {
      stopAnimation()
      setActiveTabId(next[0].id)
      setActiveAssignmentId(next[0].assignmentId ?? null)
      resetExecutionState()
    }
    // Runs only when the owner changes; tabs are read once, at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabsOwnerKnown, owner, tabsOwner, freeTabsKey])

  // Written ~500 ms after typing stops; a pending write is flushed when the
  // page is hidden or unloaded, so a quick reload keeps the last keystrokes.
  const pendingFreeTabs = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (tabsOwner !== owner) return
    const write = () => {
      pendingFreeTabs.current = null
      writeFreeTabs(freeTabsKey, tabs.filter((t) => !t.assignmentId))
    }
    pendingFreeTabs.current = write
    const timer = window.setTimeout(write, FREE_TABS_SAVE_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [tabs, tabsOwner, owner, freeTabsKey])

  useEffect(() => {
    const flush = () => pendingFreeTabs.current?.()
    window.addEventListener('pagehide', flush)
    return () => window.removeEventListener('pagehide', flush)
  }, [])

  useEffect(() => {
    if (tabsOwner !== owner) return
    const taskTabs = tabs.filter((t) => t.assignmentId)
    if (!taskTabs.length) return
    const drafts = loadDrafts(draftsKey)
    for (const t of taskTabs) drafts[t.assignmentId as string] = t.source
    try {
      window.localStorage.setItem(draftsKey, JSON.stringify(drafts))
    } catch {
      // Not saved; the code is still in its open tab.
    }
  }, [tabs, draftsKey, tabsOwner, owner])

  useEffect(() => {
    try {
      window.localStorage.setItem(COMPLETED_ASSIGNMENTS_KEY, JSON.stringify([...localCompleted]))
    } catch {
      // ignore (e.g. private browsing with storage disabled)
    }
  }, [localCompleted])

  // Records one undo point before an action (Step, one Animate tick, or a
  // whole Run) mutates the Cpu, so Step Back can later rewind past it. Capped
  // at MAX_STEP_HISTORY entries (each snapshot copies the 64KB memory array,
  // so this is bounded rather than growing for the life of a long session).
  function pushHistory() {
    const history = stepHistoryRef.current
    history.push(cpuRef.current.snapshot())
    if (history.length > MAX_STEP_HISTORY) history.shift()
    setCanStepBack(true)
  }

  function clearHistory() {
    stepHistoryRef.current = []
    setCanStepBack(false)
  }

  function toggleTheme() {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'))
  }

  function updateTab(id: string, patch: Partial<Tab>) {
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)))
  }

  function stopAnimation() {
    if (animTimerRef.current !== null) {
      window.clearInterval(animTimerRef.current)
      animTimerRef.current = null
    }
    setIsAnimating(false)
  }

  function handleAnimate() {
    if (!ensureAssembled()) return
    trackActivity('animate', activeAssignmentId)
    setIsAnimating(true)
    animTimerRef.current = window.setInterval(() => {
      const cpu = cpuRef.current
      const fromIp = cpu.ip
      const fromLine = cpu.instructions[fromIp]?.line
      pushHistory()
      try {
        cpu.step()
        setRuntimeError(null)
      } catch (e) {
        setRuntimeError(e instanceof Error ? e.message : String(e))
        stopAnimation()
        syncState()
        return
      }
      // A macro call is one source line but several instructions: stop on entering it (or jumping
      // back to it), not between its own instructions.
      const line = cpu.instructions[cpu.ip]?.line
      if (cpu.halted || cpu.waitingForInput || (breakpoints.size > 0 && line !== undefined && (line !== fromLine || cpu.ip <= fromIp) && breakpoints.has(line))) {
        stopAnimation()
      }
      syncState()
    }, ANIMATE_INTERVAL_MS)
  }

  function toggleBreakpoint(line: number) {
    const next = new Set(activeTab.breakpoints)
    if (next.has(line)) next.delete(line)
    else next.add(line)
    updateTab(activeTabId, { breakpoints: next })
  }

  function syncState() {
    const cpu = cpuRef.current
    setRegs({ ...cpu.regs })
    setFlags({ ...cpu.flags })
    setOutput(cpu.output.join(''))
    setHalted(cpu.halted)
    // An unedited example run to its exit counts for a module's Observe item.
    if (cpu.halted && cpu.steps > 0) {
      const example = EXAMPLES.find((e) => e.source === activeTab.source)
      if (example) markInteractiveDone(`example-${example.id}`)
    }
    setHitBreakpoint(cpu.hitBreakpoint)
    setWaitingForInput(cpu.waitingForInput)
    const instr = cpu.instructions[cpu.ip]
    setCurrentLine(instr ? instr.line : null)
    const history = stepHistoryRef.current
    setStepChange(describeStep(history[history.length - 1], cpu, assembledSourceRef.current))
  }

  // Starts a fresh execution session for whatever tab is now active: a new
  // Cpu (so no stale registers/memory/ports leak across tabs), cleared
  // errors/output, and a bumped cpuGeneration so the devices panel (which
  // keeps its own per-run state, like the stepper motor's angle) remounts.
  function resetExecutionState() {
    cpuRef.current = new Cpu()
    setErrors([])
    setAssembled(false)
    setRuntimeError(null)
    setInputValue('')
    setGradeReport(null)
    clearHistory()
    setCpuGeneration((g) => g + 1)
    syncState()
  }

  /** Returns whether the program assembled. */
  function handleAssemble(): boolean {
    stopAnimation()
    const { instructions, data, errors } = assemble(source)
    trackActivity('assemble', activeAssignmentId, { errors: errors.length })
    setErrors(errors)
    if (errors.length > 0) {
      setAssembled(false)
      assembledSourceRef.current = null
      return false
    }
    cpuRef.current.load(instructions, data)
    assembledSourceRef.current = source
    setAssembled(true)
    setRuntimeError(null)
    clearHistory()
    setCpuGeneration((g) => g + 1)
    syncState()
    return true
  }

  function ensureAssembled(): boolean {
    return !needsAssemble || handleAssemble()
  }

  function handleStep() {
    if (!ensureAssembled()) return
    trackActivity('step', activeAssignmentId)
    pushHistory()
    try {
      cpuRef.current.step()
      setRuntimeError(null)
    } catch (e) {
      setRuntimeError(e instanceof Error ? e.message : String(e))
    }
    syncState()
  }

  // Rewinds to the undo point recorded just before the last Step, Animate
  // tick, or Run — see pushHistory().
  function handleStepBack() {
    const prev = stepHistoryRef.current.pop()
    if (!prev) return
    cpuRef.current.restore(prev)
    setRuntimeError(null)
    setCanStepBack(stepHistoryRef.current.length > 0)
    syncState()
  }

  function handleRun() {
    if (!ensureAssembled()) return
    trackActivity('run', activeAssignmentId)
    pushHistory()
    try {
      cpuRef.current.run(100000, breakpoints)
      setRuntimeError(null)
    } catch (e) {
      setRuntimeError(e instanceof Error ? e.message : String(e))
    }
    syncState()
  }

  function handleReset() {
    stopAnimation()
    cpuRef.current.reset()
    setRuntimeError(null)
    setInputValue('')
    clearHistory()
    setCpuGeneration((g) => g + 1)
    syncState()
  }

  function handleLoadExample() {
    setObserve(null)
    loadExample(selectedExampleId)
  }

  function loadExample(exampleId: string) {
    stopAnimation()
    const example = EXAMPLES.find((e) => e.id === exampleId)
    if (!example) return
    trackActivity('load_example', null, { example: example.id })
    const tab = makeTab(example.title, example.source)
    setTabs((prev) => [...prev, tab])
    setActiveTabId(tab.id)
    resetExecutionState()
  }

  // A task opens in its own single tab (#102): again in the same tab if it
  // is open, otherwise with its saved draft. Tasks of another module close,
  // and at most MAX_TASK_TABS stay open; their code is kept as drafts.
  function handleSelectAssignment(assignment: Assignment) {
    const existing = tabs.find((t) => t.assignmentId === assignment.id)
    if (existing) {
      setActiveAssignmentId(assignment.id)
      if (existing.id !== activeTabId) handleSwitchTab(existing.id)
      return
    }
    trackActivity('open_assignment', assignment.id)
    stopAnimation()
    const tab: Tab = {
      ...makeTab(assignment.title, loadDrafts(draftsKey)[assignment.id] ?? assignment.starterSource),
      assignmentId: assignment.id,
    }
    const module = moduleOfTask(assignment.id)
    let kept = tabs.filter((t) => !t.assignmentId || moduleOfTask(t.assignmentId) === module)
    const taskTabs = kept.filter((t) => t.assignmentId)
    const drop = new Set(taskTabs.slice(0, Math.max(0, taskTabs.length - (MAX_TASK_TABS - 1))).map((t) => t.id))
    kept = kept.filter((t) => !drop.has(t.id))
    setTabs([...kept, tab])
    setActiveTabId(tab.id)
    setActiveAssignmentId(assignment.id)
    resetExecutionState()
  }

  // Every tab closes but one blank one; task code stays as drafts (#102).
  function handleCloseAllTabs() {
    setObserve(null)
    stopAnimation()
    const tab = makeTab('Untitled', BLANK_SOURCE)
    setTabs([tab])
    setActiveTabId(tab.id)
    setActiveAssignmentId(null)
    resetExecutionState()
  }

  function setNotesOpenPersist(open: boolean) {
    setNotesOpen(open)
    try {
      window.localStorage.setItem(NOTES_OPEN_KEY, open ? '1' : '0')
    } catch {
      // ignore (e.g. private browsing with storage disabled)
    }
  }

  /** Opens My Notes on a module; without one, on the module the student is on. */
  function openNotes(moduleId?: string) {
    setNotesModuleId(moduleId ?? null)
    setNotesOpenPersist(true)
  }

  function setFocusModePersist(on: boolean) {
    setFocusMode(on)
    try {
      window.localStorage.setItem(FOCUS_MODE_KEY, on ? '1' : '0')
    } catch {
      // ignore (e.g. private browsing with storage disabled)
    }
  }

  function setPathCardHiddenPersist(hidden: boolean) {
    setPathCardHidden(hidden)
    try {
      window.localStorage.setItem(PATH_CARD_HIDDEN_KEY, hidden ? '1' : '0')
    } catch {
      // ignore (e.g. private browsing with storage disabled)
    }
  }

  // The learning path's Concept step: the matching page in the Learn tab.
  function openConcept(ref: ConceptRef) {
    setObserve(null)
    setMode('learn')
    learnNav.setSection(ref.section)
    if (ref.section === 'reference') {
      learnNav.setCategoryId(ref.id)
      learnNav.setMnemonic(null)
    } else if (ref.section === 'hardware') {
      learnNav.setHwCategoryId(HARDWARE_REFERENCE.find((c) => c.topics.some((t) => t.id === ref.id))?.id ?? null)
      learnNav.setHwTopicId(ref.id)
    } else {
      learnNav.setNumCategoryId(NUMBERING_REFERENCE.find((c) => c.topics.some((t) => t.id === ref.id))?.id ?? null)
      learnNav.setNumTopicId(ref.id)
    }
  }

  // A quiz module's quiz (issues #20, #25). The card and the last "Mark as
  // read" only offer it once the rest of the checklist is done; this checks
  // again, and quiz_draw checks once more on the server.
  function openQuiz(moduleId: string) {
    const m = LEARNING_PATH.find((x) => x.id === moduleId)
    if (!m?.quiz) return
    // A passed quiz opens on that attempt's answers rather than a new draw (#99).
    const passed = moduleProgress.quizzesPassed.has(moduleId)
    if (!passed && quizBlockers(m, pathProgress) > 0) return
    setQuizReview(passed)
    setQuizModuleId(moduleId)
  }

  // An interactive item finished (a stepper reached its end, a demo halted,
  // a challenge was solved, an example ran to its exit). Recorded for every
  // module that lists it, for signed-in students only.
  function markInteractiveDone(itemId: string) {
    if (!auth.session) return
    for (const m of LEARNING_PATH) {
      if (!moduleOpen(m)) continue
      if (m.interactives?.some((i) => interactiveParts(i).includes(itemId))) moduleProgress.markInteractive(m.id, itemId)
    }
  }

  // A locked module's pages can be read ahead, but nothing done there counts
  // as lab work until the module opens (#93); module_open() in schema.sql
  // refuses the rows on the server too. Admins see every module open.
  function moduleOpen(m: LearningModule) {
    return auth.isAdmin || !moduleProgress.loaded || isUnlocked(m, pathProgress, moduleProgress.rows)
  }

  /** The locked module a page belongs to, or null when it is open (or in no module). */
  function lockedModuleOf(ref: ConceptRef): LearningModule | null {
    if (!auth.session || !moduleProgress.loaded) return null
    const owners = LEARNING_PATH.filter((m) => m.concepts.some((c) => c.section === ref.section && c.id === ref.id))
    return owners.length > 0 && !owners.some(moduleOpen) ? owners[0] : null
  }

  function topicHeader(ref: ConceptRef) {
    const locked = lockedModuleOf(ref)
    if (!locked) return null
    const n = LEARNING_PATH.indexOf(locked)
    return (
      <p className="locked-module-note">
        Module {n} is locked. You can read ahead, but this doesn't count as lab work until you finish Module {n - 1}.
      </p>
    )
  }

  // "Mark as read" at the end of a Learn page that belongs to a quiz module.
  // Only signed-in students see it; it records the read and moves on to the
  // next unread topic, or the quiz after the last one.
  function topicFooter(ref: ConceptRef) {
    if (!auth.session || !moduleProgress.loaded) return null
    const m = LEARNING_PATH.find((x) => x.quiz && x.concepts.some((c) => c.section === ref.section && c.id === ref.id))
    if (!m || !moduleOpen(m)) return null
    const unread = unreadConcepts(m, pathProgress)
    const isRead = !unread.some((c) => c.id === ref.id)
    const nextUnread = unread.find((c) => c.id !== ref.id)
    const done = isModuleDone(m, pathProgress, moduleProgress.rows.get(m.id)?.step)
    // Whether reading this page is the last thing the quiz is waiting for
    // (modules with interactives or tasks may still have other items open).
    const quizReady = !done && quizBlockers(m, pathProgress) - (isRead ? 0 : 1) === 0

    function goOn() {
      if (nextUnread) {
        openConcept(nextUnread)
        flashTarget('.learn-detail-panel')
      } else if (quizReady) {
        moduleProgress.setStep(m!.id, 'quiz')
        setQuizReview(false)
        setQuizModuleId(m!.id)
      }
    }

    return (
      <div className="read-footer">
        {isRead ? (
          <>
            <span className="read-done">✓ Marked as read</span>
            {nextUnread
              ? <button className="link-button" disabled={navLocked} onClick={() => lockNav(goOn)}>Next unread topic: {conceptTitle(nextUnread)} →</button>
              : quizReady && <button className="link-button" disabled={navLocked} onClick={() => lockNav(goOn)}>Take the quiz →</button>}
          </>
        ) : (
          <button
            className="primary"
            disabled={navLocked}
            onClick={() => lockNav(() => {
              moduleProgress.markRead(m.id, ref.id)
              goOn()
            })}
          >
            {nextUnread ? 'Mark as read → next topic' : quizReady ? 'Mark as read → take the quiz' : 'Mark as read'}
          </button>
        )}
      </div>
    )
  }

  // Observe: the example in its own tab with the panel that shows the effect.
  // Pressing Continue again returns to that tab instead of stacking copies,
  // as long as the student hasn't edited it.
  // A module's Observe step: the one-screen viewer when the module watches
  // registers, otherwise the example in the editor with its note.
  function openObserveStep(exampleId: string, panel: AsidePanel, watch: string | undefined, moduleId: string) {
    if (panel !== 'registers') {
      openExample(exampleId, panel, watch, moduleId)
      return
    }
    setMode('examples')
    setSelectedExampleId(exampleId)
    setWatchNote(null)
    setObserveCardOpen(false)
    setObserve({ moduleId, exampleId })
  }

  function openExample(exampleId: string, panel: AsidePanel, watch?: string, moduleId?: string) {
    setObserve(null)
    setMode('examples')
    setSelectedExampleId(exampleId)
    setAsideTab(panel)
    const example = EXAMPLES.find((e) => e.id === exampleId)
    const guide = LEARNING_PATH.find((m) => m.id === moduleId)?.observe?.guide
    setWatchNote(example && (watch || guide) ? { title: example.title, text: watch, guide, moduleId } : null)
    const existing = example && tabs.find((t) => t.title === example.title && t.source === example.source)
    if (existing) handleSwitchTab(existing.id)
    else loadExample(exampleId)
  }

  // A Predict question's snippet in its own tab, with HLT so Run stops at the end.
  function openSnippet(code: string) {
    setObserve(null)
    stopAnimation()
    const tab = makeTab('Predict: try it', `${code}\nHLT\n`)
    setTabs((prev) => [...prev, tab])
    setActiveTabId(tab.id)
    setActiveAssignmentId(null)
    resetExecutionState()
  }

  // "Done watching": leaves Observe for the module's next step.
  function finishObserve(moduleId: string) {
    const m = LEARNING_PATH.find((x) => x.id === moduleId)
    if (!m) return
    setObserve(null)
    setWatchNote(null)
    const next = nextStep(m, 'observe')
    moduleProgress.setStep(m.id, next)
    if (next === 'predict') setPredictModuleId(m.id)
    else if (next === 'task') {
      openAssignment(m.assignments.find((a) => !completedAssignments.has(a)) ?? m.assignments[0])
      flashTarget()
    } else if (next === 'quiz') openQuiz(m.id)
    else if (next === 'reflect') openReflect(m.id)
  }

  function doneWatchingLabel(moduleId: string) {
    const m = LEARNING_PATH.find((x) => x.id === moduleId)
    const next = m ? nextStep(m, 'observe') : 'done'
    return next === 'done' ? 'Done watching: finish module ✓' : `Done watching → ${STEPS.find((s) => s.id === next)?.label ?? next}`
  }

  // The tour runs on the Hello World example with the Registers panel open.
  function startTour(kind: 'tour' | 'tour-again') {
    setAdminOpen(false)
    setObserve(null)
    setMode('examples')
    setSelectedExampleId('hello')
    setAsideTab('registers')
    loadExample('hello')
    setOnboarding(kind)
  }

  useEffect(() => {
    if (!needsOnboarding || onboardingStarted.current) return
    onboardingStarted.current = true
    startTour('tour')
    // startTour is a fresh closure every render; start once.
  }, [needsOnboarding])

  useEffect(() => {
    if (!helpMenuOpen) return
    function onDown(e: globalThis.MouseEvent) {
      if (!helpMenuRef.current?.contains(e.target as Node)) setHelpMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [helpMenuOpen])

  function finishPlacement(score: number | null, credit: boolean) {
    setOnboarding(null)
    void auth.completeOnboarding(score, credit)
    if (credit && score !== null && score >= PLACEMENT_PASS) moduleProgress.setStep('m0', 'done')
  }

  // Reflect reached by moving on: asked once per module, then passed over (#98).
  function openReflect(moduleId: string) {
    if (moduleProgress.reflected.has(moduleId)) finishReflect(moduleId)
    else setReflectModuleId(moduleId)
  }

  // Leaves Reflect (saved or skipped): a module with nothing graded closes
  // here; otherwise its tasks or quiz decide when it is done. A module still
  // missing a task goes back to Task, and the card names what is missing
  // instead of offering Reflect again (#98).
  function finishReflect(moduleId: string) {
    setReflectModuleId(null)
    moduleProgress.markReflected(moduleId)
    const m = LEARNING_PATH.find((x) => x.id === moduleId)
    if (!m || isModuleDone(m, pathProgress, moduleProgress.rows.get(m.id)?.step)) return
    moduleProgress.setStep(m.id, nextStep(m, 'reflect'))
  }

  // Leaves the Predict step for the next one (or finishes the module).
  function finishPredict(moduleId: string) {
    setPredictModuleId(null)
    const m = LEARNING_PATH.find((x) => x.id === moduleId)
    if (!m) return
    const next = nextStep(m, 'predict')
    moduleProgress.setStep(m.id, next)
    if (next === 'task') {
      openAssignment(m.assignments.find((a) => !completedAssignments.has(a)) ?? m.assignments[0])
    } else if (next === 'quiz') {
      openQuiz(m.id)
    } else if (next === 'reflect') {
      openReflect(m.id)
    }
  }

  // Task: the assignment, with its stage/task scenario shown in Learn.
  function openAssignment(assignmentId: string) {
    setObserve(null)
    for (const stage of CURRICULUM) {
      for (const task of stage.tasks) {
        const assignment = task.assignments.find((a) => a.id === assignmentId)
        if (!assignment) continue
        setMode('learn')
        learnNav.setSection('curriculum')
        learnNav.setStageId(stage.id)
        learnNav.setTaskId(task.id)
        handleSelectAssignment(assignment)
        return
      }
    }
  }

  // Grades the editor's current source against the active assignment's test
  // cases. Runs in its own throwaway Cpu instances (see grader.ts) so it
  // never touches cpuRef — the manual Step/Run/Animate session is untouched.
  function handleRunTests() {
    const assignment = ALL_ASSIGNMENTS.find((a) => a.id === activeAssignmentId)
    if (!assignment) return
    const report = gradeSource(source, assignment.testCases, assignment.sourceRules)
    setGradeReport(report)
    if (!report.assembled || report.passedCount < report.totalCount) hintLadder.recordFailedRun()
    else if (assignment.challengeCycles && hintLadder.fails <= 1) challenges.markEligible(assignment.id)
    const passed = report.assembled && report.totalCount > 0 && report.passedCount === report.totalCount
    setUnsavedReport(null)
    void recordAttempt({
      assignmentId: assignment.id,
      passedCount: report.passedCount,
      totalCount: report.totalCount,
      assembled: report.assembled,
      source,
    }).then((saved) => {
      if (!saved) setUnsavedReport(report)
      else if (passed) setServerCompleted((prev) => (prev && !prev.has(assignment.id) ? new Set(prev).add(assignment.id) : prev))
    })
    if (passed) setLocalCompleted((prev) => (prev.has(assignment.id) ? prev : new Set(prev).add(assignment.id)))
  }

  function handleNewTab() {
    setObserve(null)
    stopAnimation()
    const tab = makeTab('Untitled', BLANK_SOURCE)
    setTabs((prev) => [...prev, tab])
    setActiveTabId(tab.id)
    setMode('new')
    resetExecutionState()
  }

  function handleSwitchTab(id: string) {
    setObserve(null)
    if (id === activeTabId) return
    stopAnimation()
    setActiveTabId(id)
    // A task's tab grades against that task.
    const assignmentId = tabs.find((t) => t.id === id)?.assignmentId
    if (assignmentId) setActiveAssignmentId(assignmentId)
    resetExecutionState()
  }

  function handleCloseTab(id: string, e: MouseEvent) {
    e.stopPropagation()
    if (tabs.length === 1) return
    const idx = tabs.findIndex((t) => t.id === id)
    const remaining = tabs.filter((t) => t.id !== id)
    setTabs(remaining)
    if (id === activeTabId) {
      stopAnimation()
      setActiveTabId(remaining[Math.max(0, idx - 1)].id)
      resetExecutionState()
    }
  }

  function handleSubmitInput() {
    pushHistory()
    try {
      cpuRef.current.provideInput(inputValue)
      setInputValue('')
      setRuntimeError(null)
    } catch (e) {
      setRuntimeError(e instanceof Error ? e.message : String(e))
    }
    syncState()
  }

  // The Hardware section's demos are fully self-contained (their own isolated
  // Cpu, their own read-only source view, their own controls) -- none of the
  // main editor/toolbar/output/aside inspects or affects them, so hide that
  // whole code-writing UI while it's open and let the Hardware content use
  // the freed-up space instead.
  const hardwareMode = mode === 'learn' && learnNav.section === 'hardware'
  // Picking another page clears a crashed Learn panel.
  const learnPlaceKey = [learnNav.section, learnNav.taskId, learnNav.categoryId, learnNav.mnemonic, learnNav.hwTopicId, learnNav.numTopicId].join('/')

  // A learning-path module can also leave out tools its pages don't need
  // (Module 0 is reading only). The Numbering Systems overview counts as its
  // first topic's page.
  const pageRef: ConceptRef | null =
    mode !== 'learn' ? null
      : learnNav.section === 'numbering'
        ? { section: 'numbering', id: learnNav.numTopicId ?? NUMBERING_REFERENCE[0].topics[0].id }
        : learnNav.section === 'hardware' && learnNav.hwTopicId ? { section: 'hardware', id: learnNav.hwTopicId }
          : learnNav.section === 'reference' && learnNav.categoryId ? { section: 'reference', id: learnNav.categoryId }
            : null
  const studentModule = auth.session && moduleProgress.loaded ? currentModule(moduleProgress.rows, pathProgress) : null
  const pageTools = pageRef ? moduleForPage(pageRef, studentModule)?.tools : undefined
  // The module a note belongs to: the open Learn page's, else the student's current one.
  const hereModule = (pageRef && moduleForPage(pageRef, studentModule)) || studentModule || LEARNING_PATH[0]
  const shownNotesModuleId = notesModuleId ?? hereModule.id

  // The Learn sidebar's module (#102): the open task's, else the open page's,
  // else the one the student is on; and which of its items is open now.
  const pathActions: PathActions = {
    rows: moduleProgress.rows,
    progress: pathProgress,
    onSetStep: moduleProgress.setStep,
    onOpenConcept: openConcept,
    onOpenExample: openObserveStep,
    onOpenAssignment: openAssignment,
    onOpenQuiz: openQuiz,
    onOpenPredict: setPredictModuleId,
    onOpenReflect: setReflectModuleId,
    onStepOpened: (moduleId, step) => trackActivity('path_step', null, { module: moduleId, step }),
    unsaved: unsavedAssignments,
    reflected: moduleProgress.reflected,
  }
  const onTask = learnNav.section === 'curriculum' && activeAssignmentId
  const sideModule = !(backendEnabled && auth.session && moduleProgress.loaded) ? null
    : (onTask && LEARNING_PATH.find((m) => m.assignments.includes(activeAssignmentId))) ||
      (pageRef && moduleForPage(pageRef, studentModule)) || studentModule
  const sideHereKey = onTask ? itemKey.task(activeAssignmentId) : pageRef ? itemKey.page(pageRef) : null

  // After every test passes: a button to the module's next task, or once all
  // of them are passed, to the module's next open item (#92), so the tasks
  // can be done one after another without hunting for them.
  function nextAfterPass(report: GradeReport) {
    const id = activeAssignmentId
    const passed = report.assembled && report.totalCount > 0 && report.passedCount === report.totalCount
    const m = id && passed ? LEARNING_PATH.find((x) => x.assignments.includes(id)) : null
    if (!m || !id) return null
    const i = m.assignments.indexOf(id)
    const nextId = [...m.assignments.slice(i + 1), ...m.assignments.slice(0, i)].find((x) => !completedAssignments.has(x))
    if (nextId) {
      return (
        <div className="next-after-pass">
          <button
            className="primary"
            disabled={navLocked}
            onClick={() => lockNav(() => {
              openAssignment(nextId)
              flashTarget(focus ? '.focus-task' : '.editor-col')
            })}
          >
            Passed. Next: {TASK_NAMES.get(nextId) ?? 'Task'} – {ASSIGNMENT_TITLES.get(nextId) ?? nextId} →
          </button>
        </div>
      )
    }
    const item = auth.session && moduleProgress.loaded
      ? moduleItems(pathActions, m).find((r) => !r.done && !r.locked && !r.key.startsWith('task-'))
      : undefined
    return (
      <div className="next-after-pass">
        {item ? (
          <button
            className="primary"
            disabled={navLocked}
            onClick={() => lockNav(() => {
              item.open()
              if (/^(read|example|interactive)-/.test(item.key)) flashTarget()
            })}
          >
            All tasks of this module are done. Next: {item.label} →
          </button>
        ) : (
          <p className="read-done">All tasks of this module are done.</p>
        )}
      </div>
    )
  }

  // Highlights (#91): the open page's, keyed `${section}:${id}`.
  const pageKey = pageRef ? `${pageRef.section}:${pageRef.id}` : null
  const pageHighlights = useMemo(
    () => (pageKey ? highlightsStore.items.filter((h) => h.concept_id === pageKey) : []),
    [highlightsStore.items, pageKey],
  )

  function addHighlight(range: Range, color: HighlightColor) {
    if (!pageKey) return
    const picked = captureSelection(range)
    if (picked) highlightsStore.add({ ...picked, color, module_id: hereModule.id, concept_id: pageKey })
  }

  function openHighlight(h: StudentHighlight) {
    const [section, ...rest] = h.concept_id.split(':')
    openConcept({ section, id: rest.join(':') } as ConceptRef)
    setScrollToHighlight(h.id)
  }

  function highlightPageTitle(conceptId: string) {
    const [section, ...rest] = conceptId.split(':')
    return conceptTitle({ section, id: rest.join(':') } as ConceptRef)
  }

  function addQuoteToNotes(text: string) {
    const topic = pageRef ? conceptTitle(pageRef) : 'Learn'
    const quote = [...text.split(/\r?\n/).filter((l) => l.trim()).map((l) => `> ${l.trim()}`), `> — ${topic}`].join('\n')
    const prev = notesStore.notes.get(hereModule.id) ?? ''
    notesStore.setNote(hereModule.id, prev.trim() ? `${prev.replace(/\s+$/, '')}\n\n${quote}\n` : `${quote}\n`)
    openNotes(hereModule.id)
  }

  const showEditor = !observe && !hardwareMode && (!pageTools || pageTools.includes('editor'))
  const showRun = !observe && !hardwareMode && (!pageTools || pageTools.includes('run'))
  const focus = focusMode && !!activeAssignmentId && showEditor && showRun && !adminOpen

  // Esc leaves focus mode, unless it is closing a dialog on top of it.
  useEffect(() => {
    if (!focus) return
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape' && !document.querySelector('.modal-backdrop, .tour-layer')) setFocusModePersist(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [focus])
  const asideTabs = observe || hardwareMode ? [] : ASIDE_TABS.filter((t) => !pageTools || pageTools.includes(t.id))
  const observeModule = observe ? LEARNING_PATH.find((m) => m.id === observe.moduleId) ?? null : null
  const observeExample = observe ? EXAMPLES.find((e) => e.id === observe.exampleId) ?? null : null
  const shownAsideTab = asideTabs.some((t) => t.id === asideTab) ? asideTab : asideTabs[0]?.id

  return (
    <div className={`app${focus ? ' focus-mode' : ''}${notesOpen ? ' notes-open' : ''}`}>
      <header>
        <div>
          <h1>x86sim</h1>
          <p>A browser-based 8086 assembly simulator inspired by emu8086.</p>
        </div>
        <div className="header-actions">
          {backendEnabled && auth.ready && (auth.session ? (
            <>
              {pathCardHidden && !adminOpen && (
                <button className="theme-toggle" onClick={() => setPathCardHiddenPersist(false)}>🧭 Learning path</button>
              )}
              {auth.isAdmin && (
                <button className="theme-toggle" onClick={() => setAdminOpen((o) => !o)}>
                  {adminOpen ? '💻 Simulator' : '📊 Admin panel'}
                </button>
              )}
              <span className="account-name" title={auth.session.user.email}>
                👤 {auth.profile?.full_name || auth.session.user.email}
              </span>
              <button className="theme-toggle" onClick={() => auth.signOut()}>Sign out</button>
            </>
          ) : (
            <button className="theme-toggle" onClick={() => setAccountOpen(true)}>👤 Sign in</button>
          ))}
          <div className="help-menu" ref={helpMenuRef}>
            <button className="theme-toggle" aria-haspopup="menu" aria-expanded={helpMenuOpen} onClick={() => setHelpMenuOpen((o) => !o)}>
              ? Help
            </button>
            {helpMenuOpen && (
              <div className="help-menu-list" role="menu">
                <button role="menuitem" onClick={() => { setHelpMenuOpen(false); startTour('tour-again') }}>Take the tour again</button>
                <button role="menuitem" onClick={() => { setHelpMenuOpen(false); setHelpOpen(true) }}>How to use simx86</button>
              </div>
            )}
          </div>
          <button className="theme-toggle" onClick={() => (notesOpen ? setNotesOpenPersist(false) : openNotes())} aria-pressed={notesOpen}>
            📝 Notes
          </button>
          <button className="theme-toggle" onClick={() => setFeedbackOpen(true)} title="Report a bug or suggest an improvement">
            💬 Feedback
            {myFeedback.unread.length > 0 && <span className="feedback-count" aria-label={`${myFeedback.unread.length} unread`}>{myFeedback.unread.length}</span>}
          </button>
          <button className="theme-toggle" onClick={toggleTheme}>
            {theme === 'dark' ? '☀️ Light' : '🌙 Dark'}
          </button>
        </div>
      </header>
      {quizModuleId && (() => {
        const quiz = findQuiz(quizModuleId)
        const module = LEARNING_PATH.find((m) => m.id === quizModuleId)
        const nextModule = module && LEARNING_PATH[LEARNING_PATH.indexOf(module) + 1]
        if (!quiz || !module) return null
        return (
          <QuizDialog
            quiz={quiz}
            topicTitle={(topic) => conceptTitle(module.concepts.find((c) => c.id === topic) ?? { section: 'numbering', id: topic })}
            draw={async () => {
              try {
                return await moduleProgress.drawQuiz(module.id)
              } catch (err) {
                // The server's checklist differs from the card's (e.g. a task passed
                // but never saved): name what it is missing (#85).
                if (!(err instanceof Error) || !err.message.includes('Finish every item')) throw err
                const missing = missingLabels(module, await moduleProgress.quizMissing(module.id))
                if (missing.length) throw new Error(`Finish every item on the checklist first. Still missing: ${missing.join('; ')}.`)
                // Nothing missing by now: the last checklist row landed between
                // the two calls (#121), so one more draw should go through.
                return await moduleProgress.drawQuiz(module.id)
              }
            }}
            submit={async (answers) => {
              const r = await moduleProgress.submitQuiz(module.id, answers)
              if (r.passed) moduleProgress.setStep(module.id, 'done')
              return r
            }}
            onReview={(topic) => {
              setQuizModuleId(null)
              const ref = module.concepts.find((c) => c.id === topic)
              if (ref) openConcept(ref)
            }}
            onClose={() => setQuizModuleId(null)}
            onReviewNotes={() => {
              setQuizModuleId(null)
              openNotes(module.id)
            }}
            storageKey={userId ? `quiz-attempt:${module.id}:${userId}` : undefined}
            // One click to the next module's first page; no timer, so the
            // right answers above can be read first (#102).
            next={nextModule && {
              label: `Start Module ${LEARNING_PATH.indexOf(nextModule)}`,
              onClick: () => {
                setQuizModuleId(null)
                // Started already: keep its step. New: it starts on Concept.
                if (!moduleProgress.rows.has(nextModule.id)) moduleProgress.setStep(nextModule.id, 'concept')
                if (nextModule.concepts[0]) openConcept(nextModule.concepts[0])
                flashTarget('.learn-detail-panel')
              },
            }}
            review={quizReview ? () => moduleProgress.reviewQuiz(module.id) : undefined}
          />
        )
      })()}
      {onboarding === 'tour' && <Tour onDone={() => setOnboarding('placement')} />}
      {onboarding === 'tour-again' && <Tour onDone={() => setOnboarding(null)} />}
      {helpOpen && (
        <HelpDialog
          onClose={() => setHelpOpen(false)}
          onOpenRegisters={() => {
            setAdminOpen(false)
            setAsideTab('registers')
          }}
          onOpenFeedback={() => setFeedbackOpen(true)}
          onOpenPath={backendEnabled && auth.session ? () => {
            setAdminOpen(false)
            setPathCardHiddenPersist(false)
          } : undefined}
        />
      )}
      {onboarding === 'placement' && <PlacementDialog onFinish={finishPlacement} />}
      {reflectModuleId && (() => {
        const module = LEARNING_PATH.find((m) => m.id === reflectModuleId)
        if (!module) return null
        return (
          <ReflectDialog
            title={module.title}
            onSave={(body) => {
              void moduleProgress.saveReflection(module.id, body)
              finishReflect(module.id)
            }}
            onSkip={() => finishReflect(module.id)}
          />
        )
      })()}
      {predictModuleId && (() => {
        const module = LEARNING_PATH.find((m) => m.id === predictModuleId)
        if (!module) return null
        const next = nextStep(module, 'predict')
        return (
          <PredictDialog
            title={module.title}
            questions={predictQuestions(module)}
            answered={moduleProgress.predicted.get(module.id) ?? new Set()}
            onAnswer={(qid, answer, correct) => moduleProgress.recordPrediction(module.id, qid, answer, correct)}
            onTryInEditor={(code) => {
              setPredictModuleId(null)
              openSnippet(code)
            }}
            onClose={() => setPredictModuleId(null)}
            next={{
              label: next === 'done' ? 'Finish module ✓' : `Continue: ${STEPS.find((s) => s.id === next)?.label ?? next} ▶`,
              onClick: () => finishPredict(module.id),
            }}
          />
        )
      })()}
      {feedbackNotice && !feedbackOpen && (
        <div className="feedback-toast no-print" role="status">
          <button
            className="link-button"
            onClick={() => {
              setFeedbackNotice(null)
              setFeedbackOpen(true)
            }}
          >
            {feedbackNotice.map((n) => <span key={n}>{n}</span>)}
          </button>
          <button className="modal-close" onClick={() => setFeedbackNotice(null)} aria-label="Dismiss">×</button>
        </div>
      )}
      {feedbackOpen && (
        <FeedbackDialog
          onClose={() => setFeedbackOpen(false)}
          mine={backendEnabled && userId ? myFeedback : undefined}
          currentSource={source}
          context={{ tab: activeTab.title, assignment: activeAssignmentId, section: mode === 'learn' ? `learn/${learnNav.section ?? 'home'}` : mode }}
        />
      )}
      {(accountOpen || confirmOpen || auth.confirmationRequested || auth.passwordRecovery || auth.linkExpired) && (
        <AccountDialog
          initialView={
            auth.passwordRecovery ? 'newpassword'
            : auth.linkExpired ? 'reset'
            : (confirmOpen || auth.confirmationRequested) && auth.pendingConfirmation ? 'confirm'
            : 'signin'
          }
          initialEmail={auth.pendingConfirmation ?? undefined}
          initialError={
            auth.linkExpired && !auth.passwordRecovery
              ? 'This reset link has expired or was already used. Enter your email to get a new one, or use the code from the email.'
              : undefined
          }
          onClose={() => {
            setAccountOpen(false)
            setConfirmOpen(false)
            auth.dismissConfirmationRequest()
            auth.dismissPasswordRecovery()
          }}
        />
      )}
      {auth.signedOutUnexpectedly && !accountOpen && (
        <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && auth.dismissSignedOutWarning()}>
          <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="signed-out-title" aria-describedby="signed-out-body">
            <div className="modal-header">
              <h2 id="signed-out-title">You have been signed out</h2>
              <button className="modal-close" onClick={() => auth.dismissSignedOutWarning()} aria-label="Close">×</button>
            </div>
            <p id="signed-out-body">
              Your session ended, so your progress is no longer being saved. Sign in again to keep your work and lab time in your record.
            </p>
            <div className="feedback-actions">
              <button onClick={() => auth.dismissSignedOutWarning()}>Not now</button>
              <button
                className="primary"
                autoFocus
                onClick={() => {
                  auth.dismissSignedOutWarning()
                  setAccountOpen(true)
                }}
              >
                Sign in
              </button>
            </div>
          </div>
        </div>
      )}
      {backendEnabled && auth.ready && !auth.session && auth.pendingConfirmation && (
        <p className="account-banner account-banner-pending no-print">
          <button className="link-button" onClick={() => setConfirmOpen(true)}>
            Your account isn't active yet. Enter the code from your email to finish signing up.
          </button>
        </p>
      )}
      {backendEnabled && auth.ready && !auth.session && !auth.pendingConfirmation && (
        <p className="account-banner no-print">
          Taking the lab course?{' '}
          <button className="link-button" onClick={() => setAccountOpen(true)}>Sign in or create an account</button>{' '}
          so your work and progress are saved.
        </p>
      )}
      {adminOpen && auth.isAdmin ? <AdminView onClose={() => setAdminOpen(false)} /> : (
      <main>
        <section className="editor-panel">
          {/* Hidden, not unmounted, in focus mode: the card remembers which module
              the student picked, and remounting it on Exit focus jumped back to
              the current module (Module 0 for some) (#92). */}
          {backendEnabled && auth.session && moduleProgress.loaded && !pathCardHidden && (
            <div hidden={focus}>
            <LearningPathCard
              rows={moduleProgress.rows}
              progress={pathProgress}
              onSetStep={moduleProgress.setStep}
              onOpenConcept={openConcept}
              onOpenExample={openObserveStep}
              onOpenAssignment={openAssignment}
              onOpenQuiz={openQuiz}
              onOpenPredict={setPredictModuleId}
              onOpenReflect={setReflectModuleId}
              reflected={moduleProgress.reflected}
              dates={(moduleId) => effectiveDates(scheduleRows, moduleId, userId, auth.profile?.class_group || null)}
              feedback={{ comments: instructorFeedback.unread, onDismiss: instructorFeedback.dismiss }}
              challengeCount={challenges.done.size}
              onStepOpened={(moduleId, step) => trackActivity('path_step', null, { module: moduleId, step })}
              onHide={() => setPathCardHiddenPersist(true)}
              collapsed={observeModule && observeExample && !observeCardOpen
                ? `Module ${LEARNING_PATH.indexOf(observeModule)} · Observe · ${observeExample.title}`
                : undefined}
              onExpand={() => setObserveCardOpen(true)}
              onCollapse={observe ? () => setObserveCardOpen(false) : undefined}
              unlockAll={auth.isAdmin}
              unsaved={unsavedAssignments}
            />
            </div>
          )}
          {backendEnabled && auth.session && moduleProgress.loaded && !observe && !focus && reviewCard && (
            <ReviewCard
              key={`${reviewCard.module.id}-${reviewCard.question.id}`}
              title={reviewCard.module.title}
              question={reviewCard.question}
              answered={reviewCard.answered}
              onAnswer={(answer, correct) => {
                setAnsweredReview({ moduleId: reviewCard.module.id, questionId: reviewCard.question.id })
                moduleProgress.recordPrediction(reviewCard.module.id, reviewCard.question.id, answer, correct, 'review')
              }}
              onDone={() => setAnsweredReview(null)}
            />
          )}
          {showEditor && !focus && (
            <div className="tabs-bar">
              {tabs.map((tab) => (
                <div
                  key={tab.id}
                  className={tab.id === activeTabId ? 'tab active' : 'tab'}
                  onClick={() => handleSwitchTab(tab.id)}
                >
                  <span className="tab-title">{tab.title}</span>
                  {tabs.length > 1 && (
                    <button
                      className="tab-close"
                      onClick={(e) => handleCloseTab(tab.id, e)}
                      title="Close tab"
                      aria-label={`Close ${tab.title}`}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
              <button className="tab-new" onClick={handleNewTab} title="New tab">+</button>
              {tabs.length > 1 && (
                <button className="tab-new tab-close-all" onClick={handleCloseAllTabs} title="Task code is kept and comes back when you open the task">
                  Close all tabs
                </button>
              )}
            </div>
          )}
          <div className="editor-row">
            {focus && (() => {
              const a = ALL_ASSIGNMENTS.find((x) => x.id === activeAssignmentId)
              return a && (
                <details className="panel focus-task" open>
                  <summary>{a.title}</summary>
                  {taskPositionLabel(a.id) && <p className="task-position">{taskPositionLabel(a.id)}</p>}
                  <p className="example-description">{a.concept}</p>
                  <h4>The tests check</h4>
                  <ul>{a.testCases.map((t) => <li key={t.name}>{t.name}</li>)}</ul>
                </details>
              )
            })()}
            {!focus && <div className="mode-sidebar">
              <div className="mode-tabs mode-tabs-vertical">
                <button className={mode === 'new' ? 'mode-tab active' : 'mode-tab'} onClick={() => { setObserve(null); setMode('new') }}>New</button>
                <button className={mode === 'examples' ? 'mode-tab active' : 'mode-tab'} onClick={() => { setObserve(null); setMode('examples') }}>Examples</button>
                <button className={mode === 'learn' ? 'mode-tab active' : 'mode-tab'} onClick={() => { setObserve(null); setMode('learn') }}>Learn</button>
              </div>
              {mode === 'new' && (
                <div className="mode-panel">
                  <p className="example-description">Start from a blank file, or pick one from Examples or Learn.</p>
                  <button onClick={handleNewTab} disabled={isAnimating}>New blank tab</button>
                </div>
              )}
              {mode === 'examples' && (
                <div className="mode-panel">
                  <div className="examples-bar">
                    <select
                      value={selectedExampleId}
                      onChange={(e) => setSelectedExampleId(e.target.value)}
                    >
                      {EXAMPLES.map((ex) => (
                        <option key={ex.id} value={ex.id}>{ex.title}</option>
                      ))}
                    </select>
                    <button onClick={handleLoadExample} disabled={isAnimating}>Load in new tab</button>
                  </div>
                  <p className="example-description">
                    {EXAMPLES.find((e) => e.id === selectedExampleId)?.description}
                  </p>
                </div>
              )}
              {mode === 'learn' && (
                <LearnSidebar
                  nav={learnNav}
                  activeAssignmentId={activeAssignmentId}
                  completedIds={completedAssignments}
                  onSelectAssignment={handleSelectAssignment}
                  moduleNav={sideModule && (
                    <nav className="learn-module-nav" aria-label={`Module ${LEARNING_PATH.indexOf(sideModule)}`}>
                      <h4 className="learn-stage-title">
                        <span className="path-module-no">Module {LEARNING_PATH.indexOf(sideModule)}</span> {sideModule.title}
                      </h4>
                      <ModuleItemList items={moduleItems(pathActions, sideModule)} hereKey={sideHereKey} />
                    </nav>
                  )}
                />
              )}
            </div>}
            <div className="editor-col">
              {observeModule && observeExample && (
                <ErrorBoundary resetKey={observeExample.id}>
                  <ObserveView
                    key={observeExample.id}
                    title={observeExample.title}
                    source={observeExample.source}
                    summary={observeModule.observe?.watch}
                    guide={observeModule.observe?.guide}
                    next={auth.session ? { label: doneWatchingLabel(observeModule.id), onClick: () => lockNav(() => finishObserve(observeModule.id)) } : undefined}
                    registers={observeModule.observe?.registers}
                    callouts={observeModule.observe?.callouts?.[observeExample.id]}
                    onDone={() => markInteractiveDone(`example-${observeExample.id}`)}
                    onOpenInEditor={() => openExample(observeExample.id, 'registers')}
                  />
                </ErrorBoundary>
              )}
              {mode === 'learn' && !focus && (
                <ErrorBoundary resetKey={learnPlaceKey}>
                  <LearnDetail
                    nav={learnNav}
                    activeAssignmentId={activeAssignmentId}
                    completedIds={completedAssignments}
                    topicFooter={backendEnabled ? topicFooter : undefined}
                    topicHeader={backendEnabled ? topicHeader : undefined}
                    interactivesDone={interactivesDone}
                    onInteractiveDone={markInteractiveDone}
                  />
                </ErrorBoundary>
              )}
              {watchNote && mode === 'examples' && activeTab.title === watchNote.title && (
                <div className="panel watch-note">
                  <div className="path-header">
                    <h3>What to watch</h3>
                    <button className="modal-close" onClick={() => setWatchNote(null)} aria-label="Hide">×</button>
                  </div>
                  {watchNote.text && <p className="example-description">{watchNote.text}</p>}
                  {watchNote.guide && <ul className="watch-guide">{watchNote.guide.map((g) => <li key={g}>{g}</li>)}</ul>}
                  {watchNote.moduleId && auth.session && (
                    <button className="primary" onClick={() => finishObserve(watchNote.moduleId as string)}>
                      {doneWatchingLabel(watchNote.moduleId)}
                    </button>
                  )}
                </div>
              )}
              {showEditor && (
                <CodeEditor
                  key={activeTabId}
                  value={source}
                  onChange={(v) => updateTab(activeTabId, { source: v })}
                  breakpoints={breakpoints}
                  onToggleBreakpoint={toggleBreakpoint}
                  currentLine={currentLine}
                  errorLines={new Set(errors.map((e) => e.line))}
                  theme={theme}
                />
              )}
              {showRun && <WhatChanged change={stepChange} />}
            </div>
          </div>
          {showRun && (
            <>
              <div className="toolbar">
                <button onClick={() => handleAssemble()} disabled={isAnimating}>Assemble</button>
                <button onClick={handleRunTests} disabled={isAnimating || !activeAssignmentId}>Run Tests</button>
                <button onClick={handleStepBack} disabled={!canStepBack || isAnimating} title="Undo the last Step/Animate tick/Run">⏪ Step Back</button>
                <button onClick={handleStep} disabled={!canRun}>Step ▶</button>
                <button onClick={handleRun} disabled={!canRun}>Run</button>
                {isAnimating
                  ? <button onClick={stopAnimation}>⏹ Stop</button>
                  : <button onClick={handleAnimate} disabled={!canRun}>▶ Animate</button>}
                <button onClick={handleReset} disabled={!assembled || isAnimating}>Reset</button>
                {breakpoints.size > 0 && (
                  <button onClick={() => updateTab(activeTabId, { breakpoints: new Set() })} disabled={isAnimating}>
                    Clear breakpoints
                  </button>
                )}
                {focus
                  ? <button className="focus-toggle" onClick={() => setFocusModePersist(false)}>Exit focus</button>
                  : activeAssignmentId && (
                    <button className="focus-toggle" onClick={() => setFocusModePersist(true)} title="Show only the task, the editor and the registers">
                      ⛶ Focus
                    </button>
                  )}
              </div>
              {activeAssignmentId && (
                <p className="status">
                  Testing against: {ALL_ASSIGNMENTS.find((a) => a.id === activeAssignmentId)?.title}
                  {completedAssignments.has(activeAssignmentId) ? ' ✓ completed' : ''}
                </p>
              )}
              {errors.length > 0 && (
                <ul className="errors">
                  {errors.map((e, i) => {
                    const lineText = source.split('\n')[e.line - 1] ?? ''
                    return (
                      <li key={i}>
                        <div>
                          Line {e.line}{e.column ? `, Column ${e.column}` : ''}: {e.message}
                        </div>
                        {e.column && (
                          <pre className="error-preview">
                            {lineText + '\n' + ' '.repeat(e.column - 1) + '^'.repeat(Math.max(1, e.length ?? 1))}
                          </pre>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
              {assembled && (
                <p className="status">
                  {halted
                    ? 'Program halted.'
                    : hitBreakpoint
                      ? `⏸ Paused at breakpoint: line ${currentLine ?? '-'}`
                      : `Next line: ${currentLine ?? '-'}`}
                </p>
              )}
              {runtimeError && <p className="status error">Runtime error: {runtimeError}</p>}
              {waitingForInput && (
                <div className="panel input-request">
                  <h3>Waiting for keyboard input</h3>
                  <p className="status">
                    {waitingForInput.kind === 'char'
                      ? 'The program is reading a character (INT 21h, AH=01h).'
                      : `The program is reading a line of up to ${waitingForInput.maxLen} characters (INT 21h, AH=0Ah).`}
                  </p>
                  <div className="input-request-row">
                    <input
                      autoFocus
                      className="input-request-field"
                      value={inputValue}
                      maxLength={waitingForInput.kind === 'string' ? waitingForInput.maxLen : 1}
                      onChange={(e) => setInputValue(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') handleSubmitInput() }}
                    />
                    <button onClick={handleSubmitInput}>Send</button>
                  </div>
                </div>
              )}
              <div className="panel">
                <h3>Output</h3>
                {output ? (
                  <pre className="output">{output}</pre>
                ) : assembled && halted ? (
                  // Most tasks print nothing: say the run finished and where the result is,
                  // so an empty panel doesn't read as "my program didn't run" (#41).
                  <p className="output output-empty">
                    The program finished without printing anything. Its results are in the registers and memory.
                    Check the Registers panel, or press Run Tests to grade your work.
                  </p>
                ) : (
                  <pre className="output">(no output yet)</pre>
                )}
              </div>
              {gradeReport && nextAfterPass(gradeReport)}
              {gradeReport && <GraderView report={gradeReport} />}
              {gradeReport && gradeReport === unsavedReport && (
                <p className="feedback-error">Your result could not be saved. Check your connection and press Run Tests again.</p>
              )}
              {(() => {
                // The challenge appears once the assignment is passed within two runs (or was completed before).
                const a = ALL_ASSIGNMENTS.find((x) => x.id === activeAssignmentId)
                if (!a?.challengeCycles || !gradeReport) return null
                const passed = gradeReport.assembled && gradeReport.totalCount > 0 && gradeReport.passedCount === gradeReport.totalCount
                const before = challenges.done.has(a.id)
                if (!before && !challenges.eligible.has(a.id) && !(passed && hintLadder.fails <= 1)) return null
                return (
                  <ChallengePanel
                    limit={a.challengeCycles}
                    cycles={gradeReport.results.reduce((n, r) => n + r.cycles, 0)}
                    passed={passed}
                    completedBefore={before}
                    onComplete={() => challenges.complete(a.id, gradeReport.results.reduce((n, r) => n + r.cycles, 0), a.challengeCycles as number)}
                  />
                )
              })()}
              {activeAssignmentId && hintLadder.available && (
                <HintLadder
                  key={activeAssignmentId}
                  hints={ALL_ASSIGNMENTS.find((a) => a.id === activeAssignmentId)?.hints ?? ['', '', '']}
                  level={hintLadder.level}
                  onReveal={hintLadder.revealNext}
                  solution={ALL_ASSIGNMENTS.find((a) => a.id === activeAssignmentId)?.workedSolution}
                  solutionReady={hintLadder.fails >= SOLUTION_AFTER_FAILS}
                  onSolutionViewed={() => trackActivity('solution_viewed', activeAssignmentId)}
                />
              )}
            </>
          )}
        </section>
        {asideTabs.length > 0 && (
        <aside className={focus || shownAsideTab === 'registers' ? 'aside-compact' : undefined}>
          {focus && <WhatChanged change={stepChange} className="what-changed-aside" />}
          {focus && <RegisterView regs={regs} flags={flags} stepKey={cpuRef.current.steps} />}
          {!focus && <>
          <div className="mode-tabs aside-tabs">
            {asideTabs.map((t) => (
              <button
                key={t.id}
                className={shownAsideTab === t.id ? 'mode-tab active' : 'mode-tab'}
                onClick={() => setAsideTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
          {shownAsideTab === 'registers' && <RegisterView regs={regs} flags={flags} stepKey={cpuRef.current.steps} />}
          {shownAsideTab === 'stack' && (
            <StackView
              key={`stack-${cpuGeneration}`}
              memory={cpuRef.current.memory}
              data={cpuRef.current.data}
              sp={regs.SP}
              bp={regs.BP}
              lastInstructionMnemonic={cpuRef.current.lastInstruction?.mnemonic ?? null}
              steps={cpuRef.current.steps}
            />
          )}
          {shownAsideTab === 'devices' && (
            // Run Tests grades in its own Cpus, so on its own the panel showed
            // nothing of the tested program (feedback #44). Until the student
            // steps or runs, it shows where the last test left the devices.
            gradeReport?.devices && cpuRef.current.steps === 0
              ? (
                <DevicesView
                  key={`devices-test-${cpuGeneration}`}
                  ports={gradeReport.devices.ports}
                  ppi={gradeReport.devices.ppi}
                  note={`After Run Tests: the devices as the last test ("${gradeReport.devices.testName}") left them. Step or Run to see your own run.`}
                />
              )
              : <DevicesView key={`devices-${cpuGeneration}`} ports={cpuRef.current.ports} ppi={cpuRef.current.ppi} />
          )}
          {shownAsideTab === 'memory' && (
            <MemoryView memory={cpuRef.current.memory} dataLabels={cpuRef.current.dataLabels} sp={regs.SP} segments={regs} />
          )}
          {shownAsideTab === 'profiler' && (
            <ProfilerView
              cycles={cpuRef.current.cycles}
              profile={cpuRef.current.profile}
              steps={cpuRef.current.steps}
              peakStackBytes={cpuRef.current.peakStackBytes}
              memoryWrites={cpuRef.current.memoryWrites}
              data={cpuRef.current.data}
              instructionCount={cpuRef.current.instructions.length}
            />
          )}
          </>}
        </aside>
        )}
      </main>
      )}
      {notesOpen && (
        <NotesPanel
          highlights={highlightsStore.items}
          pageTitle={highlightPageTitle}
          onOpenHighlight={openHighlight}
          moduleId={shownNotesModuleId}
          onSelect={(id) => setNotesModuleId(id)}
          notes={notesStore.notes}
          loaded={notesStore.loaded}
          saveState={notesStore.saveState}
          onChange={notesStore.setNote}
          onClose={() => setNotesOpenPersist(false)}
        />
      )}
      {mode === 'learn' && <AddToNotes onAdd={addQuoteToNotes} onHighlight={pageKey ? addHighlight : undefined} />}
      {mode === 'learn' && !focus && pageKey && (
        <PageHighlights
          items={pageHighlights}
          onRemove={highlightsStore.remove}
          scrollTo={scrollToHighlight}
          onScrolled={clearScrollToHighlight}
        />
      )}
      <footer className="app-footer">
        <p>
          Developed by Dr. Murat Adnan TAMER as part of the Microprocessors course at Haliç
          University, Faculty of Engineering. Open source, released under the MIT License.
        </p>
      </footer>
    </div>
  )
}
