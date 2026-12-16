#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Génère les 5 workflows n8n d'AfriBot (source UNIQUE des fichiers JSON).

Usage :
    python3 n8n/generate_n8n_workflows.py                    # écrit n8n/workflows/
    python3 n8n/generate_n8n_workflows.py --output-dir /tmp/x
    python3 n8n/generate_n8n_workflows.py --check            # échoue si les JSON committés sont périmés
    python3 n8n/generate_n8n_workflows.py --api-url https://tonbot.com

Principes :
  * n8n ne fait QUE planifier et appeler l'API AfriBot (/api/n8n/*). Il ne
    parle jamais à Evolution API : tout envoi WhatsApp passe par AfriBot, qui
    applique les garde-fous Meta (opt-in, STOP, fenêtre 24 h, templates,
    plafond horaire, blockRate).
  * Authentification : credential n8n « Header Auth » nommée
    « AfriBot API (n8n) » (en-tête X-AfriBot-Api-Key = AFRIBOT_N8N_API_KEY).
    Aucun secret dans ces fichiers.
  * URL de l'API : par défaut le conteneur AfriBot du docker-compose
    (http://afribot_app:3001), écrite en dur — pas de $env (bloqué par défaut
    dans les versions récentes de n8n).
  * Identifiants de nœuds déterministes (uuid5) : régénérer ne produit aucun
    diff si rien n'a changé.

Les fichiers .ps1 historiques (build-01/02.ps1) sont remplacés par ce script.
"""
import argparse
import json
import os
import sys
import uuid
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_API_URL = "http://afribot_app:3001"
CREDENTIAL_NAME = "AfriBot API (n8n)"
CREDENTIAL_ID = "afribot-n8n-api-key"
ID_NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "https://github.com/bensawadogo/Bot-Whatsapp/n8n")


def node_id(workflow: str, name: str) -> str:
    return str(uuid.uuid5(ID_NAMESPACE, "%s/%s" % (workflow, name)))


def schedule_trigger(workflow: str, name: str, cron: str, position: List[int]) -> Dict[str, Any]:
    return {
        "parameters": {"rule": {"interval": [{"field": "cronExpression", "expression": cron}]}},
        "id": node_id(workflow, name),
        "name": name,
        "type": "n8n-nodes-base.scheduleTrigger",
        "typeVersion": 1.2,
        "position": position,
    }


def afribot_request(
    workflow: str,
    name: str,
    method: str,
    path: str,
    position: List[int],
    api_url: str,
    batch_interval_ms: Optional[int] = None,
) -> Dict[str, Any]:
    """Nœud HTTP Request vers l'API AfriBot (credential Header Auth).

    `path` peut contenir une expression n8n ({{ $json.x }}) : l'URL devient
    alors une expression (préfixe « = »).
    """
    url = api_url.rstrip("/") + path
    if "{{" in url:
        url = "=" + url
    options: Dict[str, Any] = {"timeout": 30000}
    if batch_interval_ms is not None:
        # Un appel à la fois, espacés : pas de rafale vers WhatsApp.
        options["batching"] = {"batch": {"batchSize": 1, "batchInterval": batch_interval_ms}}
    return {
        "parameters": {
            "method": method,
            "url": url,
            "authentication": "genericCredentialType",
            "genericAuthType": "httpHeaderAuth",
            "options": options,
        },
        "id": node_id(workflow, name),
        "name": name,
        "type": "n8n-nodes-base.httpRequest",
        "typeVersion": 4.2,
        "position": position,
        "credentials": {"httpHeaderAuth": {"id": CREDENTIAL_ID, "name": CREDENTIAL_NAME}},
    }


def split_out(workflow: str, name: str, field: str, position: List[int]) -> Dict[str, Any]:
    return {
        "parameters": {"fieldToSplitOut": field, "options": {}},
        "id": node_id(workflow, name),
        "name": name,
        "type": "n8n-nodes-base.splitOut",
        "typeVersion": 1,
        "position": position,
    }


def chain(*names: str) -> Dict[str, Any]:
    """Connexions linéaires A → B → C (clés = NOMS des nœuds, format n8n)."""
    connections: Dict[str, Any] = {}
    for source, target in zip(names, names[1:]):
        connections[source] = {"main": [[{"node": target, "type": "main", "index": 0}]]}
    return connections


def workflow(name: str, nodes: List[Dict[str, Any]], connections: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "name": name,
        "nodes": nodes,
        "connections": connections,
        "active": False,
        "settings": {"executionOrder": "v1"},
        "pinData": {},
        "meta": {"templateCredsSetupCompleted": False},
    }


def build_daily_report(api_url: str) -> Dict[str, Any]:
    """01 — Rapport journalier envoyé au commerçant (chaque jour à 21:00)."""
    wf = "workflow-01-daily-report"
    trigger, send = "Chaque jour à 21:00", "Envoyer le rapport du jour"
    return workflow(
        "AfriBot — Rapport journalier",
        [
            schedule_trigger(wf, trigger, "0 21 * * *", [240, 300]),
            afribot_request(wf, send, "POST", "/api/n8n/reports/daily/send", [480, 300], api_url),
        ],
        chain(trigger, send),
    )


def build_weekly_report(api_url: str) -> Dict[str, Any]:
    """02 — Rapport hebdomadaire envoyé au commerçant (lundi à 08:00)."""
    wf = "workflow-02-weekly-report"
    trigger, send = "Chaque lundi à 08:00", "Envoyer le rapport hebdomadaire"
    return workflow(
        "AfriBot — Rapport hebdomadaire",
        [
            schedule_trigger(wf, trigger, "0 8 * * 1", [240, 300]),
            afribot_request(wf, send, "POST", "/api/n8n/reports/weekly/send", [480, 300], api_url),
        ],
        chain(trigger, send),
    )


def build_followup(api_url: str) -> Dict[str, Any]:
    """03 — Relance des commandes abandonnées depuis 24 h (toutes les heures, 09:00-19:00)."""
    wf = "workflow-03-followup"
    trigger = "Toutes les heures (09:00-19:00)"
    fetch = "Commandes abandonnées (24 h)"
    split = "Une commande par élément"
    send = "Relancer la commande"
    return workflow(
        "AfriBot — Relance commandes abandonnées",
        [
            schedule_trigger(wf, trigger, "0 9-19 * * *", [240, 300]),
            afribot_request(wf, fetch, "GET", "/api/n8n/orders/abandoned", [480, 300], api_url),
            split_out(wf, split, "data", [720, 300]),
            afribot_request(
                wf,
                send,
                "POST",
                "/api/n8n/orders/{{ $json.orderId }}/follow-up",
                [960, 300],
                api_url,
                batch_interval_ms=3000,
            ),
        ],
        chain(trigger, fetch, split, send),
    )


def build_stock_alert(api_url: str) -> Dict[str, Any]:
    """04 — Alerte stock bas (toutes les 2 h de 08:00 à 20:00, dédupliquée 24 h côté AfriBot)."""
    wf = "workflow-04-stock-alert"
    trigger, send = "Toutes les 2 h (08:00-20:00)", "Alerter si stock bas"
    return workflow(
        "AfriBot — Alerte stock bas",
        [
            schedule_trigger(wf, trigger, "0 8-20/2 * * *", [240, 300]),
            afribot_request(wf, send, "POST", "/api/n8n/stock/low/alert", [480, 300], api_url),
        ],
        chain(trigger, send),
    )


def build_broadcast(api_url: str) -> Dict[str, Any]:
    """05 — Lance les campagnes broadcast PLANIFIÉES au dashboard (toutes les 15 min)."""
    wf = "workflow-05-broadcast"
    trigger = "Toutes les 15 minutes"
    fetch = "Campagnes planifiées échues"
    split = "Une campagne par élément"
    launch = "Lancer la campagne"
    return workflow(
        "AfriBot — Broadcast opt-in planifié",
        [
            schedule_trigger(wf, trigger, "*/15 * * * *", [240, 300]),
            afribot_request(wf, fetch, "GET", "/api/n8n/campaigns/due", [480, 300], api_url),
            split_out(wf, split, "data", [720, 300]),
            afribot_request(
                wf,
                launch,
                "POST",
                "/api/n8n/campaigns/{{ $json.id }}/launch",
                [960, 300],
                api_url,
                batch_interval_ms=1000,
            ),
        ],
        chain(trigger, fetch, split, launch),
    )


WORKFLOWS: List[Tuple[str, Any]] = [
    ("workflow-01-daily-report.json", build_daily_report),
    ("workflow-02-weekly-report.json", build_weekly_report),
    ("workflow-03-followup.json", build_followup),
    ("workflow-04-stock-alert.json", build_stock_alert),
    ("workflow-05-broadcast.json", build_broadcast),
]


def render(data: Dict[str, Any]) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Génère les workflows n8n d'AfriBot.")
    parser.add_argument(
        "--output-dir",
        default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "workflows"),
        help="Répertoire de sortie des fichiers JSON (défaut : n8n/workflows).",
    )
    parser.add_argument(
        "--api-url",
        default=DEFAULT_API_URL,
        help="URL de base de l'API AfriBot vue depuis n8n (défaut : %s)." % DEFAULT_API_URL,
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="N'écrit rien : échoue (code 1) si un fichier du répertoire diffère de la génération.",
    )
    args = parser.parse_args()

    out_dir = os.path.realpath(args.output_dir)
    stale: List[str] = []
    if not args.check:
        os.makedirs(out_dir, exist_ok=True)

    for filename, builder in WORKFLOWS:
        content = render(builder(args.api_url))
        path = os.path.join(out_dir, filename)
        if args.check:
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    current: Optional[str] = fh.read()
            except OSError:
                current = None
            if current != content:
                stale.append(filename)
            continue
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        print("%s : OK" % filename)

    if args.check:
        if stale:
            print("Workflows périmés (relancer le générateur) : %s" % ", ".join(stale), file=sys.stderr)
            return 1
        print("Workflows à jour (%d)." % len(WORKFLOWS))
        return 0

    print("\nGénération terminée : %d workflow(s) dans %s" % (len(WORKFLOWS), out_dir))
    return 0


if __name__ == "__main__":
    sys.exit(main())
