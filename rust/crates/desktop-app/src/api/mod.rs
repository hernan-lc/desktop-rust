//! GitHub REST/GraphQL client — port of `app/src/lib/api.ts` + `http.ts`.

// These modules preserve the typed legacy port surface even where the active
// Tao/Wry shell exercises only a subset of it in a binary crate.
#![allow(dead_code)]

pub mod client;
pub mod endpoints;

#[allow(unused_imports)]
pub use client::ApiClient;
#[allow(unused_imports)]
pub use endpoints::{
    DOTCOM_API_ENDPOINT, DOTCOM_HTML_URL, get_absolute_url, get_dot_com_api_endpoint,
    get_endpoint_for_repository, get_enterprise_api_url, get_html_url,
    get_next_page_path_from_link, get_oauth_authorization_url,
};
