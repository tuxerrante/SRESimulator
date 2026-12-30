import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Github } from "@/components/icons/Github";
import { APP_VERSION, REPO_URL } from "@/lib/release";

export default function AboutPage() {
  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
      <div className="flex-1 flex flex-col items-center px-6 py-12">
        <div className="w-full max-w-xl">
          <div className="flex items-center gap-3 mb-8">
            <Link
              href="/"
              className="text-zinc-500 hover:text-zinc-300 transition-colors"
            >
              <ArrowLeft size={20} />
            </Link>
            <h1 className="text-2xl font-bold tracking-tight">About</h1>
          </div>

          <div className="space-y-6 text-zinc-400 text-sm leading-relaxed">
            <p>
              <span className="text-zinc-200 font-semibold">SRE Simulator</span>{" "}
              is a break-fix training game for OpenShift, ARO HCP, and AKS.
              An AI Dungeon Master breaks your session in creative ways, then
              judges your investigation skills while you frantically type{" "}
              <code className="text-amber-400 bg-zinc-900 px-1 rounded">oc get nodes</code>{" "}
              or{" "}
              <code className="text-amber-400 bg-zinc-900 px-1 rounded">kubectl get nodes</code>.
            </p>

            <p>
              Built by someone who has spent too many on-call nights staring at
              dashboards, fueled by coffee and the occasional existential
              question: &ldquo;Is the cluster down, or is it just me?&rdquo;
            </p>

            <p>
              If you find this useful, broken, or hilariously wrong &mdash;
              contributions, issues, and memes are all welcome.
            </p>

            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 text-zinc-300 hover:text-amber-400 transition-colors"
              >
                <Github size={18} />
                Source on GitHub
              </a>
              <a
                href={`${REPO_URL}/issues`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-zinc-300 hover:text-amber-400 transition-colors"
              >
                Report a problem
              </a>
            </div>

            <section id="privacy" className="scroll-mt-8 space-y-4 border-t border-zinc-800 pt-6">
              <h2 className="text-lg font-semibold text-zinc-200">Privacy</h2>
              <p className="text-zinc-300">
                Do not paste real logs, names or secrets into the game.
              </p>
              <ul className="list-disc space-y-3 pl-5">
                <li>
                  <span className="text-zinc-200">AI.</span> Your chat messages, the commands
                  you run and their output go to an outside AI service, which writes the
                  answers. On the public site this is OpenRouter, which passes them to the
                  company that runs the model. Your callsign and GitHub name are not sent.
                </li>
                <li>
                  <span className="text-zinc-200">Every game.</span> We store the scenario, your
                  callsign or GitHub name, the commands you ran, the score with its reasons, the
                  number of messages and the time played. We do not store the text of the chat.
                  These records have no fixed end date. The game itself stays in this browser
                  tab until you close it.
                </li>
                <li>
                  <span className="text-zinc-200">Guests.</span> To allow one guest game a day,
                  we turn your network address and browser details (such as language, time zone
                  and screen size) into codes that do not show the originals. We store those
                  codes, and they block a new guest game for 24 hours. A cookie with the browser
                  code lasts 30 days. Cloudflare Turnstile checks that you are not a bot.
                </li>
                <li>
                  <span className="text-zinc-200">GitHub players.</span> We store your public
                  GitHub id, user name, display name and picture link, with no fixed end date.
                  Your best scores can appear on the public leaderboard under your user name.
                  The sign-in cookie lasts 7 days.
                </li>
                <li>
                  <span className="text-zinc-200">Errors.</span> If error reports are turned on,
                  they go to Sentry with a random code for your browser and the step of the game.
                  They do not include your messages or commands.
                </li>
              </ul>
              <p>
                To have your data deleted,{" "}
                <a
                  href={`${REPO_URL}/issues`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-zinc-300 underline hover:text-amber-400"
                >
                  open an issue on GitHub
                </a>
                .
              </p>
            </section>
          </div>
        </div>
      </div>

      <footer className="text-center text-zinc-700 text-xs py-4">
        SRE Simulator &mdash; Investigation training powered by AI
        <span className="mx-2">&middot;</span>
        <span>{APP_VERSION}</span>
      </footer>
    </div>
  );
}
