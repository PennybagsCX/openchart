// Purpose: Configure Clerk's renderer provider for the shared app in a browser.
import { ClerkProvider } from "@clerk/react";
import { accountAppearance } from "@openchart/app/features/account/appearance";
import type { PropsWithChildren } from "react";

/**
 * Creates the required web account provider for one application mount. Clerk owns
 * its session lifecycle; the host has already parsed the publishable key. Unlike
 * Desktop there is no native OAuth bridge, so no redirect protocols are passed and
 * the sign-in modal never navigates the app.
 * @example bootstrap(connection, createClerkProvider(publishableKey), webHost);
 */
export function createClerkProvider(publishableKey: string) {
  return ({ children }: PropsWithChildren) => (
    <ClerkProvider
      publishableKey={publishableKey}
      // Sign-in renders in Clerk's modal; Clerk never navigates the app.
      routerPush={() => {}}
      routerReplace={() => {}}
      appearance={accountAppearance}
    >
      {children}
    </ClerkProvider>
  );
}
