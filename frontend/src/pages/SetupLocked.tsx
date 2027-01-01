import "./AuthPages.css";
import StatePanel from "../components/StatePanel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";

function SetupLocked() {
  useDocumentTitle("Set up Aurral");
  const logo = useSiteLogo();
  return (
    <div className="onboarding-page">
      <div className="onboarding-card-shell">
        <img
          src={logo.src}
          alt="Aurral"
          className={`onboarding-logo-anchor onboarding-logo-anchor--hero${logo.className}`}
        />
        <StatePanel
          heading="h1"
          title="Open your setup link"
          message={
            <>
              Aurral printed a private link in the terminal when it started. Open it in this browser
              to create your admin account. To see it again, run <code>aurral up</code> on the
              server.
            </>
          }
        />
      </div>
    </div>
  );
}

export default SetupLocked;
