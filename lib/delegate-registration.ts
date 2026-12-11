import type { ProfileFields, ProfilePatch } from "@/lib/siwe/types";

/** Focus areas a delegate may pick, per the registration design. */
export const MAX_FOCUS_AREAS = 3;

/**
 * The editable form. `picture` is deliberately absent: the avatar upload route
 * commits it server-side, so the form reads it from the session rather than
 * holding a second, divergent copy.
 */
export type DelegateRegistrationForm = {
  name: string;
  twitter: string;
  discourseUsername: string;
  bio: string;
  statement: string;
  focusAreas: string[];
  isSeekingDelegation: boolean;
};

export const EMPTY_REGISTRATION_FORM: DelegateRegistrationForm = {
  name: "",
  twitter: "",
  discourseUsername: "",
  bio: "",
  statement: "",
  focusAreas: [],
  isSeekingDelegation: false,
};

export type RegistrationErrors = Partial<Record<"name", string>>;

/**
 * Hydrate the form from a resolved profile. Nullable indexer fields collapse to
 * empty strings so every input stays controlled.
 */
export function toRegistrationForm(
  profile: Partial<ProfileFields> | undefined
): DelegateRegistrationForm {
  return {
    name: profile?.name ?? "",
    twitter: profile?.twitter ?? "",
    discourseUsername: profile?.discourseUsername ?? "",
    bio: profile?.bio ?? "",
    statement: profile?.statement ?? "",
    focusAreas: profile?.issues ?? [],
    isSeekingDelegation: profile?.isSeekingDelegation ?? false,
  };
}

/**
 * Send only changes made in this form, so another tab's updates survive.
 * An explicitly cleared field hides its imported value too.
 */
export function toProfilePatch(
  form: DelegateRegistrationForm,
  initial: DelegateRegistrationForm
): ProfilePatch {
  const patch: ProfilePatch = {};
  const clearFields: (keyof ProfileFields)[] = [];
  for (const field of [
    "name",
    "twitter",
    "discourseUsername",
    "bio",
    "statement",
  ] as const) {
    const value = form[field].trim();
    if (value === initial[field].trim()) continue;
    if (value) patch[field] = value;
    else clearFields.push(field);
  }
  if (patch.discourseUsername !== undefined)
    clearFields.push("discourseProfileLink");
  if (
    form.focusAreas.length !== initial.focusAreas.length ||
    form.focusAreas.some((area, i) => area !== initial.focusAreas[i])
  ) {
    if (form.focusAreas.length > 0) patch.issues = form.focusAreas;
    else clearFields.push("issues");
  }
  if (form.isSeekingDelegation !== initial.isSeekingDelegation) {
    patch.isSeekingDelegation = form.isSeekingDelegation;
  }
  if (clearFields.length > 0) patch.clearFields = clearFields;
  return patch;
}

/**
 * Require a display name on initial registration. Existing delegates can
 * remove theirs.
 */
export function validateRegistrationForm(
  form: DelegateRegistrationForm,
  canRemoveName = false
): RegistrationErrors {
  const errors: RegistrationErrors = {};
  if (!canRemoveName && form.name.trim() === "") {
    errors.name = "Display name is required.";
  }
  return errors;
}

/**
 * Append a focus area, ignoring blanks, case-insensitive duplicates, and
 * anything beyond the cap.
 */
export function addFocusArea(focusAreas: string[], value: string): string[] {
  const trimmed = value.trim();
  if (trimmed === "") return [...focusAreas];
  if (focusAreas.length >= MAX_FOCUS_AREAS) return [...focusAreas];

  const exists = focusAreas.some(
    (area) => area.toLowerCase() === trimmed.toLowerCase()
  );
  if (exists) return [...focusAreas];

  return [...focusAreas, trimmed];
}
