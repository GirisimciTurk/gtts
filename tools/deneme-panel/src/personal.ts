import { createContext, useContext } from "react";

/** True in a person's own space ("Tek başıma"): no manager, no team, nobody to approve a request. */
export const PersonalContext = createContext(false);
export const usePersonal = (): boolean => useContext(PersonalContext);
