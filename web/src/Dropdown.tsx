import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

export interface DropdownOption {
  value: string;
  label: string;
  hint?: string;
}

export interface DropdownState {
  open: boolean;
  active: number;
}

export type DropdownAction =
  | { type: "open"; selectedIndex: number; count: number }
  | { type: "close" }
  | { type: "next"; count: number }
  | { type: "prev"; count: number }
  | { type: "first" }
  | { type: "last"; count: number }
  | { type: "setActive"; index: number };

const CLOSED: DropdownState = { open: false, active: -1 };

/** Pure state moves for the dropdowns: open, move, close. Used by the UI and by the tests. */
export function dropdownReduce(state: DropdownState, action: DropdownAction): DropdownState {
  switch (action.type) {
    case "open":
      return { open: true, active: action.count > 0 ? (action.selectedIndex >= 0 ? action.selectedIndex : 0) : -1 };
    case "close":
      return CLOSED;
    case "next":
      return state.open && action.count > 0 ? { ...state, active: state.active < 0 ? 0 : (state.active + 1) % action.count } : state;
    case "prev":
      return state.open && action.count > 0 ? { ...state, active: state.active < 0 ? action.count - 1 : (state.active - 1 + action.count) % action.count } : state;
    case "first":
      return state.open ? { ...state, active: 0 } : state;
    case "last":
      return state.open && action.count > 0 ? { ...state, active: action.count - 1 } : state;
    case "setActive":
      return { ...state, active: action.index };
    default:
      return state;
  }
}

export interface KeyResult {
  state: DropdownState;
  pick: boolean;
}

/**
 * Keyboard handling shared by both pickers. Arrows and Home/End move the active
 * item, Enter/Space picks it when the list is open, Escape closes the list.
 * When closed, ArrowDown/ArrowUp open the list.
 */
export function dropdownKey(state: DropdownState, key: string, selectedIndex: number, count: number): KeyResult {
  if (!state.open) {
    if (key === "ArrowDown" || key === "ArrowUp") {
      return { state: dropdownReduce(state, { type: "open", selectedIndex, count }), pick: false };
    }
    return { state, pick: false };
  }
  switch (key) {
    case "ArrowDown":
      return { state: dropdownReduce(state, { type: "next", count }), pick: false };
    case "ArrowUp":
      return { state: dropdownReduce(state, { type: "prev", count }), pick: false };
    case "Home":
      return { state: dropdownReduce(state, { type: "first" }), pick: false };
    case "End":
      return { state: dropdownReduce(state, { type: "last", count }), pick: false };
    case "Enter":
    case " ":
      return { state, pick: count > 0 && state.active >= 0 && state.active < count };
    case "Escape":
      return { state: dropdownReduce(state, { type: "close" }), pick: false };
    default:
      return { state, pick: false };
  }
}

/** Picks the second option after opening the list, the way a keyboard user would. */
export function pickSecondOption(options: Array<{ value: string }>): string | null {
  let state = dropdownReduce(CLOSED, { type: "open", selectedIndex: -1, count: options.length });
  state = dropdownKey(state, "ArrowDown", -1, options.length).state;
  const result = dropdownKey(state, "Enter", -1, options.length);
  if (!result.pick) return null;
  return options[state.active]?.value ?? null;
}

function useOutsideClose(open: boolean, rootRef: { current: HTMLDivElement | null }, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) close();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, rootRef, close]);
}

export interface DropdownProps {
  id: string;
  value: string;
  options: DropdownOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel?: string;
  emptyText?: string;
}

/** A plain button + list dropdown that works in WebView2 and every browser. */
export function Dropdown({ id, value, options, onChange, placeholder, disabled, ariaLabel, emptyText }: DropdownProps) {
  const listId = useId();
  const [state, setState] = useState<DropdownState>(CLOSED);
  const rootRef = useRef<HTMLDivElement>(null);
  useOutsideClose(state.open, rootRef, () => setState(CLOSED));

  const selected = options.find((option) => option.value === value) ?? (value ? { value, label: value } : null);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const pickIndex = (index: number): void => {
    const option = options[index];
    if (option) onChange(option.value);
  };
  const openList = (): void => setState((previous) => dropdownReduce(previous, { type: "open", selectedIndex, count: options.length }));
  const closeList = (): void => setState(CLOSED);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const result = dropdownKey(state, event.key, selectedIndex, options.length);
    if (result.pick) {
      event.preventDefault();
      pickIndex(state.active);
      setState(CLOSED);
      return;
    }
    if (result.state !== state) {
      if (["ArrowDown", "ArrowUp", "Home", "End", "Escape", "Enter", " "].includes(event.key)) event.preventDefault();
      setState(result.state);
    }
  };

  return (
    <div className={`dd${state.open ? " open" : ""}`} ref={rootRef}>
      <button
        id={id}
        type="button"
        className="dd-btn"
        role="combobox"
        aria-expanded={state.open}
        aria-haspopup="listbox"
        aria-controls={listId}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (state.open ? closeList() : openList())}
        onKeyDown={onKeyDown}
      >
        <span className={`dd-value${selected ? "" : " ph"}`}>{selected ? selected.label : (placeholder ?? "Select…")}</span>
        <span className="dd-caret" aria-hidden="true">▾</span>
      </button>
      {state.open ? (
        <div className="dd-list" id={listId} role="listbox" aria-label={ariaLabel}>
          {options.length === 0 ? (
            <div className="dd-empty">{emptyText ?? "No options"}</div>
          ) : (
            options.map((option, index) => (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={option.value === value}
                className={`dd-opt${option.value === value ? " on" : ""}${index === state.active ? " active" : ""}`}
                onMouseEnter={() => setState((previous) => ({ ...previous, active: index }))}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  pickIndex(index);
                  setState(CLOSED);
                }}
              >
                <span className="dd-opt-label">{option.label}</span>
                {option.hint ? <span className="dd-opt-hint">{option.hint}</span> : null}
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

export interface ModelPickerProps {
  id: string;
  value: string;
  options: string[];
  onType: (value: string) => void;
  onPick: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  emptyText?: string;
}

/**
 * Model picker for the saved provider: type a name, or open the list of models
 * the local engine returned and pick one with a click or the keyboard.
 */
export function ModelPicker({ id, value, options, onType, onPick, placeholder, disabled, emptyText }: ModelPickerProps) {
  const listId = useId();
  const [state, setState] = useState<DropdownState>(CLOSED);
  const rootRef = useRef<HTMLDivElement>(null);
  useOutsideClose(state.open, rootRef, () => setState(CLOSED));

  const selectedIndex = options.indexOf(value);
  const pickIndex = (index: number): void => {
    const model = options[index];
    if (model) onPick(model);
  };
  const openList = (): void => setState((previous) => dropdownReduce(previous, { type: "open", selectedIndex, count: options.length }));
  const closeList = (): void => setState(CLOSED);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const result = dropdownKey(state, event.key, selectedIndex, options.length);
    if (result.pick) {
      event.preventDefault();
      pickIndex(state.active);
      setState(CLOSED);
      return;
    }
    if (result.state !== state) {
      if (["ArrowDown", "ArrowUp", "Home", "End", "Escape", "Enter", " "].includes(event.key)) event.preventDefault();
      setState(result.state);
    }
  };

  return (
    <div className={`picker dd${state.open ? " open" : ""}`} ref={rootRef}>
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={state.open}
        aria-autocomplete="list"
        aria-controls={listId}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onType(event.target.value)}
        onClick={() => {
          if (!state.open) openList();
        }}
        onKeyDown={onKeyDown}
      />
      <button
        type="button"
        className="picker-toggle"
        aria-label="Show models"
        aria-haspopup="listbox"
        aria-controls={listId}
        aria-expanded={state.open}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => (state.open ? closeList() : openList())}
      >
        <span aria-hidden="true">▾</span>
      </button>
      {state.open ? (
        <div className="dd-list picker-list" id={listId} role="listbox" aria-label="Models">
          {options.length === 0 ? (
            <div className="dd-empty">{emptyText ?? "No models found"}</div>
          ) : (
            options.map((model, index) => (
              <button
                key={model}
                type="button"
                role="option"
                aria-selected={model === value}
                className={`dd-opt${model === value ? " on" : ""}${index === state.active ? " active" : ""}`}
                onMouseEnter={() => setState((previous) => ({ ...previous, active: index }))}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  pickIndex(index);
                  setState(CLOSED);
                }}
              >
                <span className="dd-opt-label">{model}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
