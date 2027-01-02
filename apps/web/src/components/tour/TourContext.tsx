import { createContext, useContext } from 'react';

/** What the rest of the app (the Help centre, the palette) can ask of the first-login tour. */
export interface TourApi {
  /** There is a tour for this user (a signed-in work or platform account). */
  available: boolean;
  /** The tour is on screen now. */
  active: boolean;
  status: 'new' | 'in_progress' | 'completed' | 'dismissed';
  /**
   * Where a resumed tour opens (0-based) and the number of steps of this user's tour, counted the way the tour card
   * counts them: a step that cannot be shown now (the hidden video) is left out.
   */
  step: number;
  total: number;
  /** Replay from the first step. */
  start: () => void;
  /** Carry on from the saved step (after Skip or a closed tab). */
  resume: () => void;
  /** The "continue the tour?" offer after a reload is waiting or on screen. */
  offering: boolean;
}

export const NO_TOUR: TourApi = {
  available: false,
  active: false,
  offering: false,
  status: 'completed',
  step: 0,
  total: 0,
  start: () => undefined,
  resume: () => undefined,
};

export const TourContext = createContext<TourApi>(NO_TOUR);
export const useTour = (): TourApi => useContext(TourContext);
